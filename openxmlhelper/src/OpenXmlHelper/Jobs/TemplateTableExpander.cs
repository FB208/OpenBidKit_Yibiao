using System.Globalization;
using System.Text.RegularExpressions;
using DocumentFormat.OpenXml;
using DocumentFormat.OpenXml.Packaging;
using Yibiao.OpenXmlHelper.Ooxml;
using Wp = DocumentFormat.OpenXml.Wordprocessing;

namespace Yibiao.OpenXmlHelper.Jobs;

/// <summary>
/// 按 table_expansions 对列表表格中的样板数据行做无损克隆扩行，并将分类请求中的定位号、顺延表底候选与样板行字段分类同步映射到扩行后的表格。
/// </summary>
static class TemplateTableExpander
{
    const string Word2010Namespace = "http://schemas.microsoft.com/office/word/2010/wordml";

    /// <summary>执行动态扩行并返回最新扫描结果及映射后的分类请求；无扩行时仅扫描一次并原样返回请求。</summary>
    public static (TemplateFieldCandidateFile Scan, ApplyTemplateFieldsRequest Request) ExpandAndRewrite(
        WordprocessingDocument document,
        IReadOnlyList<TemplateChapterRange> chapterRanges,
        HashSet<string>? scope,
        ApplyTemplateFieldsRequest request)
    {
        var preScan = TemplateFieldScanner.Scan(document, chapterRanges);
        if (request.TableExpansions is not { Count: > 0 })
        {
            return (preScan, request);
        }

        var plans = BuildExpansionPlans(preScan, scope, request);
        var activePlans = plans.Where(plan => plan.InsertedCount > 0).ToList();
        if (activePlans.Count == 0)
        {
            return (preScan, request);
        }

        foreach (var plan in activePlans)
        {
            CloneTemplateRows(plan);
        }

        var postScan = TemplateFieldScanner.Scan(document, chapterRanges);
        var rewritten = RewriteRequest(request, preScan, postScan, activePlans);
        return (postScan, rewritten);
    }

    sealed record TableExpansionPlan(
        string TableId,
        Wp.Table Table,
        string TableLocationPrefix,
        string TableLocatorPrefix,
        int TemplateRow,
        int TemplateEndRow,
        int InsertedCount);

    /// <summary>校验每条扩行指令的目标表格、范围与样板行，识别已有同构连续数据行区间并计算实际需插入的行数。</summary>
    static List<TableExpansionPlan> BuildExpansionPlans(
        TemplateFieldCandidateFile preScan,
        HashSet<string>? scope,
        ApplyTemplateFieldsRequest request)
    {
        var seenTables = new HashSet<string>(StringComparer.Ordinal);
        var fieldNamesByTargetId = new Dictionary<string, HashSet<string>>(StringComparer.Ordinal);
        foreach (var item in request.Fields ?? [])
        {
            var targetId = (item.CandidateId ?? "").Trim();
            var name = (item.Name ?? "").Trim();
            if (targetId.Length == 0 || name.Length == 0) continue;
            if (!fieldNamesByTargetId.TryGetValue(targetId, out var set))
            {
                fieldNamesByTargetId[targetId] = set = new HashSet<string>(StringComparer.Ordinal);
            }
            if (item.Parts is { Count: > 0 } parts)
            {
                foreach (var part in parts.Where(p => !string.IsNullOrWhiteSpace(p.Name)))
                {
                    set.Add(part.Name.Trim());
                }
            }
            else
            {
                set.Add(name);
            }
        }

        var tableEntriesById = preScan.Paragraphs
            .Where(entry => !string.IsNullOrWhiteSpace(entry.TableId))
            .GroupBy(entry => entry.TableId!, StringComparer.Ordinal)
            .ToDictionary(group => group.Key, group => group.First(), StringComparer.Ordinal);

        var errors = new List<string>();
        var plans = new List<TableExpansionPlan>();
        foreach (var spec in request.TableExpansions)
        {
            var tableId = (spec.TableId ?? "").Trim();
            if (tableId.Length == 0)
            {
                errors.Add("table_expansions 存在空的 table_id");
                continue;
            }
            if (!seenTables.Add(tableId))
            {
                errors.Add($"table_expansions 重复指定了表格 {tableId}");
                continue;
            }
            if (!tableEntriesById.TryGetValue(tableId, out var sampleEntry))
            {
                errors.Add($"table_expansions 指定的表格 {tableId} 不存在");
                continue;
            }
            if (scope is not null && (sampleEntry.Chapter?.Id is not { } chapterId || !scope.Contains(chapterId)))
            {
                errors.Add($"table_expansions 指定的表格 {tableId} 不在当前章节范围内");
                continue;
            }
            var table = sampleEntry.Paragraph.Ancestors<Wp.Table>().FirstOrDefault();
            var rowMarkerIndex = sampleEntry.Location.LastIndexOf("/row/", StringComparison.Ordinal);
            if (table is null || rowMarkerIndex <= 0)
            {
                errors.Add($"table_expansions 无法解析表格 {tableId} 的结构路径");
                continue;
            }
            var tableLocationPrefix = sampleEntry.Location[..rowMarkerIndex];
            var tableLocatorPrefix = TemplateFieldScanner.ToLocator(tableLocationPrefix);
            var rows = TemplateFieldScanner.BuildTableRows(table);
            if (spec.TemplateRow < 1 || spec.TemplateRow > rows.Count)
            {
                errors.Add($"表格 {tableId} 只有 {rows.Count} 行，template_row={spec.TemplateRow} 越界");
                continue;
            }
            if (spec.RowCount < 1)
            {
                errors.Add($"表格 {tableId} 的 row_count 必须大于等于 1");
                continue;
            }

            var templateRowInfo = rows[spec.TemplateRow - 1];
            var templateSignature = GridSignature(templateRowInfo);
            var templateContinuationCols = VerticalMergeContinuationColumns(templateRowInfo);
            var templateFieldNames = CollectRowFieldNames(
                preScan,
                request.Positions,
                fieldNamesByTargetId,
                tableId,
                tableLocatorPrefix,
                spec.TemplateRow);

            var templateEndRow = spec.TemplateRow;
            for (var rowNumber = spec.TemplateRow + 1; rowNumber <= rows.Count; rowNumber += 1)
            {
                var candidateRow = rows[rowNumber - 1];
                if (!string.Equals(GridSignature(candidateRow), templateSignature, StringComparison.Ordinal))
                {
                    break;
                }
                if (!VerticalMergeContinuationColumns(candidateRow).SetEquals(templateContinuationCols))
                {
                    break;
                }
                var rowFields = CollectRowFieldNames(
                    preScan,
                    request.Positions,
                    fieldNamesByTargetId,
                    tableId,
                    tableLocatorPrefix,
                    rowNumber);
                // 同构后续行须绑定在样板行的同一批列字段内（不引入“合计”等独立新字段，且确有列字段绑定）。
                if (rowFields.Count == 0 || templateFieldNames.Count == 0 || !rowFields.IsSubsetOf(templateFieldNames))
                {
                    break;
                }
                templateEndRow = rowNumber;
            }

            var existingCount = templateEndRow - spec.TemplateRow + 1;
            var insertedCount = Math.Max(0, spec.RowCount - existingCount);
            plans.Add(new TableExpansionPlan(
                tableId,
                table,
                tableLocationPrefix,
                tableLocatorPrefix,
                spec.TemplateRow,
                templateEndRow,
                insertedCount));
        }

        if (errors.Count > 0)
        {
            throw new InvalidOperationException($"table_expansions 无效：{string.Join("；", errors)}");
        }
        return plans;
    }

    static string GridSignature(TemplateFieldScanner.TableRowInfo row) =>
        string.Join(",", row.Cells.Select(cell => $"{cell.ColumnStart}:{cell.ColumnSpan}"));

    static HashSet<int> VerticalMergeContinuationColumns(TemplateFieldScanner.TableRowInfo row) =>
        row.Cells
            .Where(cell =>
            {
                var merge = cell.Cell.TableCellProperties?.VerticalMerge;
                return merge is not null && merge.Val?.Value != Wp.MergedCellValues.Restart;
            })
            .Select(cell => cell.ColumnStart)
            .ToHashSet();

    /// <summary>收集某一行通过初始候选或补充位置绑定的字段名称集合。</summary>
    static HashSet<string> CollectRowFieldNames(
        TemplateFieldCandidateFile scan,
        IReadOnlyList<TemplatePosition>? positions,
        IReadOnlyDictionary<string, HashSet<string>> fieldNamesByTargetId,
        string tableId,
        string tableLocatorPrefix,
        int rowNumber)
    {
        var result = new HashSet<string>(StringComparer.Ordinal);
        foreach (var candidate in scan.Candidates.Where(item => item.TableId == tableId && item.RowNumber == rowNumber))
        {
            if (fieldNamesByTargetId.TryGetValue(candidate.CandidateId, out var names))
            {
                result.UnionWith(names);
            }
        }
        var rowPrefix = $"{tableLocatorPrefix}.r{rowNumber.ToString(CultureInfo.InvariantCulture)}.";
        foreach (var pos in positions ?? [])
        {
            var at = (pos.At ?? "").Trim();
            var id = (pos.Id ?? "").Trim();
            if (!at.StartsWith(rowPrefix, StringComparison.Ordinal)) continue;
            if (fieldNamesByTargetId.TryGetValue(id, out var names))
            {
                result.UnionWith(names);
            }
        }
        return result;
    }

    /// <summary>克隆 template_row 的 XML 行结构并紧接在已有连续数据行末尾之后插入，顺延表底行。</summary>
    static void CloneTemplateRows(TableExpansionPlan plan)
    {
        var tableRows = plan.Table.Elements<Wp.TableRow>().ToList();
        var templateSnapshot = (Wp.TableRow)tableRows[plan.TemplateRow - 1].CloneNode(true);
        var anchor = tableRows[plan.TemplateEndRow - 1];
        for (var index = 0; index < plan.InsertedCount; index += 1)
        {
            var clone = (Wp.TableRow)templateSnapshot.CloneNode(true);
            RemoveRevisionIds(clone);
            WordStructure.RemoveBookmarks(clone.Descendants<Wp.BookmarkStart>().ToList());
            // 仅移除纵向合并起始标记 Restart；保留空白续接格的 VerticalMerge，维持跨行合并结构并避免重扫凭空多出未分类候选。
            foreach (var properties in clone.Elements<Wp.TableCell>().Select(cell => cell.TableCellProperties).OfType<Wp.TableCellProperties>())
            {
                var merge = properties.VerticalMerge;
                if (merge is not null && merge.Val?.Value == Wp.MergedCellValues.Restart)
                {
                    WordStructure.Remove(merge);
                }
            }
            anchor.InsertAfterSelf(clone);
            anchor = clone;
        }
    }

    /// <summary>将顺延行的定位号和候选 ID 映射到扩行后位置，并将样板行的字段分类、忽略项、补充位置和删除文字复制到全部新增行。</summary>
    static ApplyTemplateFieldsRequest RewriteRequest(
        ApplyTemplateFieldsRequest request,
        TemplateFieldCandidateFile preScan,
        TemplateFieldCandidateFile postScan,
        IReadOnlyList<TableExpansionPlan> plans)
    {
        var plansById = plans.ToDictionary(plan => plan.TableId, StringComparer.Ordinal);
        var postCandidatesByTableRowKey = BuildTableRowCandidateLookup(postScan, plansById);

        // 1. 建立顺延表底行的旧候选 ID -> 新候选 ID 映射
        var shiftedCandidateIds = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var candidate in preScan.Candidates)
        {
            if (candidate.TableId is null
                || candidate.RowNumber is not int oldRow
                || !plansById.TryGetValue(candidate.TableId, out var plan)
                || oldRow <= plan.TemplateEndRow)
            {
                continue;
            }
            var newRow = oldRow + plan.InsertedCount;
            var cellKey = BuildCandidateRelativeKey(candidate, plan.TableLocationPrefix);
            if (postCandidatesByTableRowKey.TryGetValue((plan.TableId, newRow, cellKey), out var mapped))
            {
                shiftedCandidateIds[candidate.CandidateId] = mapped.CandidateId;
            }
        }

        string MapCandidateId(string id) =>
            shiftedCandidateIds.TryGetValue(id, out var replaced) ? replaced : id;

        string ShiftLocator(string? locator)
        {
            var text = (locator ?? "").Trim();
            foreach (var plan in plans)
            {
                if (TryParseTableRowLocator(text, plan.TableLocatorPrefix, out var rowNumber, out var suffix)
                    && rowNumber > plan.TemplateEndRow)
                {
                    return $"{plan.TableLocatorPrefix}.r{(rowNumber + plan.InsertedCount).ToString(CultureInfo.InvariantCulture)}{suffix}";
                }
            }
            return text;
        }

        // 2. 重写顺延行上的字段候选、忽略候选、补充位置、去掉原文和可重复条目
        var nextFields = (request.Fields ?? []).Select(item => new TemplateFieldSelection
        {
            CandidateId = MapCandidateId((item.CandidateId ?? "").Trim()),
            Name = item.Name,
            Subject = item.Subject,
            FillBy = item.FillBy,
            Instruction = item.Instruction,
            Parts = item.Parts,
        }).ToList();

        var nextIgnored = (request.IgnoredCandidateIds ?? [])
            .Select(id => MapCandidateId((id ?? "").Trim()))
            .ToList();

        var nextPositions = (request.Positions ?? []).Select(pos => new TemplatePosition
        {
            Id = (pos.Id ?? "").Trim(),
            At = ShiftLocator(pos.At),
            Op = pos.Op,
            Before = pos.Before,
            After = pos.After,
            Text = pos.Text,
            Options = pos.Options,
        }).ToList();

        var nextRemovals = (request.Removals ?? []).Select(rem => new TemplateRemoval
        {
            At = ShiftLocator(rem.At),
            Text = rem.Text,
            Before = rem.Before,
            After = rem.After,
            Kind = rem.Kind,
        }).ToList();

        var nextRepeats = (request.Repeats ?? []).Select(repeat => new TemplateRepeat
        {
            Entries = (repeat.Entries ?? []).Select(entry => new TemplateRepeatEntry
            {
                From = ShiftLocator(entry.From),
                To = string.IsNullOrWhiteSpace(entry.To) ? null : ShiftLocator(entry.To),
            }).ToList(),
        }).ToList();

        // 3. 将每个扩行表 template_row 的分类决策完整复制到所有新增克隆行
        var originalFieldsById = (request.Fields ?? [])
            .Where(item => !string.IsNullOrWhiteSpace(item.CandidateId))
            .GroupBy(item => item.CandidateId.Trim(), StringComparer.Ordinal)
            .ToDictionary(group => group.Key, group => group.ToList(), StringComparer.Ordinal);
        var originalIgnoredSet = (request.IgnoredCandidateIds ?? [])
            .Select(id => (id ?? "").Trim())
            .Where(id => id.Length > 0)
            .ToHashSet(StringComparer.Ordinal);
        var usedPositionIds = nextPositions.Select(pos => pos.Id).Where(id => id.Length > 0)
            .Concat(postScan.Candidates.Select(c => c.CandidateId))
            .ToHashSet(StringComparer.Ordinal);

        foreach (var plan in plans)
        {
            var templateRowCandidates = preScan.Candidates
                .Where(c => c.TableId == plan.TableId && c.RowNumber == plan.TemplateRow)
                .ToList();
            var templateRowPositions = (request.Positions ?? [])
                .Where(pos => TryParseTableRowLocator((pos.At ?? "").Trim(), plan.TableLocatorPrefix, out var rowNum, out _)
                    && rowNum == plan.TemplateRow)
                .ToList();
            var templateRowRemovals = (request.Removals ?? [])
                .Where(rem => TryParseTableRowLocator((rem.At ?? "").Trim(), plan.TableLocatorPrefix, out var rowNum, out _)
                    && rowNum == plan.TemplateRow)
                .ToList();

            for (var offset = 1; offset <= plan.InsertedCount; offset += 1)
            {
                var targetRow = plan.TemplateEndRow + offset;
                foreach (var tplCandidate in templateRowCandidates)
                {
                    var cellKey = BuildCandidateRelativeKey(tplCandidate, plan.TableLocationPrefix);
                    if (!postCandidatesByTableRowKey.TryGetValue((plan.TableId, targetRow, cellKey), out var clonedCandidate))
                    {
                        continue;
                    }
                    if (originalFieldsById.TryGetValue(tplCandidate.CandidateId, out var boundSelections))
                    {
                        foreach (var sel in boundSelections)
                        {
                            nextFields.Add(new TemplateFieldSelection
                            {
                                CandidateId = clonedCandidate.CandidateId,
                                Name = sel.Name,
                                Subject = sel.Subject,
                                FillBy = sel.FillBy,
                                Instruction = sel.Instruction,
                                Parts = sel.Parts,
                            });
                        }
                    }
                    else if (originalIgnoredSet.Contains(tplCandidate.CandidateId))
                    {
                        nextIgnored.Add(clonedCandidate.CandidateId);
                    }
                }

                foreach (var tplPos in templateRowPositions)
                {
                    TryParseTableRowLocator(tplPos.At.Trim(), plan.TableLocatorPrefix, out _, out var suffix);
                    var baseId = $"{tplPos.Id.Trim()}__r{targetRow.ToString(CultureInfo.InvariantCulture)}";
                    var clonedId = baseId;
                    var dup = 1;
                    while (!usedPositionIds.Add(clonedId))
                    {
                        clonedId = $"{baseId}_{dup++}";
                    }
                    nextPositions.Add(new TemplatePosition
                    {
                        Id = clonedId,
                        At = $"{plan.TableLocatorPrefix}.r{targetRow.ToString(CultureInfo.InvariantCulture)}{suffix}",
                        Op = tplPos.Op,
                        Before = tplPos.Before,
                        After = tplPos.After,
                        Text = tplPos.Text,
                        Options = tplPos.Options,
                    });
                    var origPosId = tplPos.Id.Trim();
                    if (originalFieldsById.TryGetValue(origPosId, out var boundSelections))
                    {
                        foreach (var sel in boundSelections)
                        {
                            nextFields.Add(new TemplateFieldSelection
                            {
                                CandidateId = clonedId,
                                Name = sel.Name,
                                Subject = sel.Subject,
                                FillBy = sel.FillBy,
                                Instruction = sel.Instruction,
                                Parts = sel.Parts,
                            });
                        }
                    }
                    else if (originalIgnoredSet.Contains(origPosId))
                    {
                        nextIgnored.Add(clonedId);
                    }
                }

                foreach (var tplRem in templateRowRemovals)
                {
                    TryParseTableRowLocator(tplRem.At.Trim(), plan.TableLocatorPrefix, out _, out var suffix);
                    nextRemovals.Add(new TemplateRemoval
                    {
                        At = $"{plan.TableLocatorPrefix}.r{targetRow.ToString(CultureInfo.InvariantCulture)}{suffix}",
                        Text = tplRem.Text,
                        Before = tplRem.Before,
                        After = tplRem.After,
                        Kind = tplRem.Kind,
                    });
                }
            }
        }

        return new ApplyTemplateFieldsRequest
        {
            Action = request.Action,
            Input = request.Input,
            Output = request.Output,
            FieldsOutput = request.FieldsOutput,
            Fields = nextFields,
            IgnoredCandidateIds = nextIgnored,
            Positions = nextPositions,
            Removals = nextRemovals,
            Headings = request.Headings,
            Repeats = nextRepeats,
            TableExpansions = request.TableExpansions,
            ScopeChapterIds = request.ScopeChapterIds,
        };
    }

    static Dictionary<(string TableId, int Row, string CellKey), TemplateFieldCandidate> BuildTableRowCandidateLookup(
        TemplateFieldCandidateFile scan,
        IReadOnlyDictionary<string, TableExpansionPlan> plansById)
    {
        var map = new Dictionary<(string TableId, int Row, string CellKey), TemplateFieldCandidate>();
        foreach (var candidate in scan.Candidates)
        {
            if (candidate.TableId is null
                || candidate.RowNumber is not int row
                || !plansById.TryGetValue(candidate.TableId, out var plan))
            {
                continue;
            }
            var key = BuildCandidateRelativeKey(candidate, plan.TableLocationPrefix);
            map.TryAdd((plan.TableId, row, key), candidate);
        }
        return map;
    }

    /// <summary>提取候选在所在表格单行内的稳定相对签名（去掉行号，保留单元格/段落路径与偏移）。</summary>
    static string BuildCandidateRelativeKey(TemplateFieldCandidate candidate, string tableLocationPrefix)
    {
        var prefix = $"{tableLocationPrefix}/row/";
        var relative = candidate.Location;
        if (relative.StartsWith(prefix, StringComparison.Ordinal))
        {
            var rest = relative[prefix.Length..];
            var slash = rest.IndexOf('/');
            relative = slash >= 0 ? rest[slash..] : "";
        }
        return $"{relative}\u0000{candidate.Kind}\u0000{candidate.Start}\u0000{candidate.Length}";
    }

    static bool TryParseTableRowLocator(string locator, string tableLocatorPrefix, out int rowNumber, out string suffix)
    {
        rowNumber = 0;
        suffix = "";
        var head = $"{tableLocatorPrefix}.r";
        if (!locator.StartsWith(head, StringComparison.Ordinal)) return false;
        var rest = locator[head.Length..];
        var dot = rest.IndexOf('.');
        var digits = dot >= 0 ? rest[..dot] : rest;
        if (!int.TryParse(digits, NumberStyles.None, CultureInfo.InvariantCulture, out rowNumber)) return false;
        suffix = dot >= 0 ? rest[dot..] : "";
        return true;
    }

    static void RemoveRevisionIds(OpenXmlElement root)
    {
        foreach (var element in root.Descendants().Prepend(root))
        {
            element.RemoveAttribute("paraId", Word2010Namespace);
            element.RemoveAttribute("textId", Word2010Namespace);
        }
    }
}
