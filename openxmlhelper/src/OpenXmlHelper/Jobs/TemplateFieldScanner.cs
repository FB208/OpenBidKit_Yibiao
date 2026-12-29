using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using DocumentFormat.OpenXml;
using DocumentFormat.OpenXml.Packaging;
using Wp = DocumentFormat.OpenXml.Wordprocessing;

namespace Yibiao.OpenXmlHelper.Jobs;

/// <summary>扫描投标模板正文中的通用格式占位、空单元格与勾选项，输出供 Agent 按语义分类的稳定候选。</summary>
static class TemplateFieldScanner
{
    const RegexOptions PatternOptions = RegexOptions.CultureInvariant | RegexOptions.Compiled;
    const int ContextRadius = 60;
    const int CellContextTextLimit = 40;

    static readonly Regex PlaceholderPattern = new(
        @"_{2,}|＿{2,}|【\s*待填写\s*[：:]?[^】]*】|\(\s*\)|（\s*）",
        PatternOptions);
    static readonly Regex TrailingLabelPattern = new(
        @"(?<label>[\p{L}\p{N}（）()《》/·\-]{2,30})[：:]\s*$",
        PatternOptions);
    static readonly Regex SpacedLabelPrefixPattern = new(
        @"^\s*(?<label>[\p{L}\p{N}](?:[ 　\t]+[\p{L}\p{N}]){1,5})[：:]",
        PatternOptions);
    static readonly Regex ExplicitNamePattern = new(
        @"【\s*待填写\s*[：:]\s*(?<name>[^】]+)】",
        PatternOptions);
    static readonly Regex BracketHintPattern = new(@"[（(](?<hint>[^（）()\r\n]{1,20})[）)]", PatternOptions);
    static readonly Regex TrailingHintPattern = new(@"[（(](?<hint>[^（）()\r\n]{1,20})[）)]\s*$", PatternOptions);
    static readonly Regex InnerBlankPattern = new(@"[ 　]{2,}", PatternOptions);
    static readonly Regex BlankGapPattern = new(
        @"(?<label>[\p{L}\p{N}（）()《》/·\-]{2,30})[：:](?<gap>[ 　]*)(?<hint>[（(][^（）()\r\n]{1,12}[）)])[ 　。.]*$",
        PatternOptions);
    static readonly Regex DateGapPattern = new(@"(?<y>[ 　]+)年(?<m>[ 　]+)月(?<d>[ 　]+)日", PatternOptions);
    internal static readonly Regex CheckboxOptionPattern = new(@"[□☐](?<option>[^□☐]*)", PatternOptions);
    static readonly Regex NumberedGroupPattern = new(
        @"^(?:[（(][一二三四五六七八九十百0-9]+[）)]|[一二三四五六七八九十百]+[、.．]|[0-9]+[、.．])\s*\S+",
        PatternOptions);
    static readonly Regex SentenceLikePattern = new(@"[。；;！？!?：:]", PatternOptions);
    static readonly Regex EllipsisCellPattern = new(@"^(?:…|\.{3,}|·{3,}|。{3,})+$", PatternOptions);
    static readonly Regex PureNumberPattern = new(@"^[0-9]{1,3}$", PatternOptions);

    public static TemplateFieldCandidateFile Scan(
        WordprocessingDocument document,
        IReadOnlyList<TemplateChapterRange>? chapterRanges = null)
    {
        var part = document.MainDocumentPart ?? throw new InvalidOperationException("投标模版缺少正文部件");
        var body = part.Document.Body ?? throw new InvalidOperationException("投标模版正文为空");
        var result = new TemplateFieldCandidateFile();
        var state = new ScanState();
        var order = 0;
        var blocks = body.ChildElements.ToList();
        var chapters = NormalizeChapterRanges(chapterRanges, blocks.Count);

        for (var blockIndex = 0; blockIndex < blocks.Count; blockIndex += 1)
        {
            var block = blocks[blockIndex];
            var blockPath = $"body/{blockIndex}:{block.LocalName}";
            var firstCandidate = result.Candidates.Count;
            var firstParagraph = state.Paragraphs.Count;
            var checkboxGroup = CollectCheckboxParagraphs(blocks, blockIndex);
            if (checkboxGroup.Count >= 2)
            {
                for (var offset = 0; offset < checkboxGroup.Count; offset += 1)
                {
                    RegisterParagraph(state, checkboxGroup[offset], $"body/{blockIndex + offset}:{checkboxGroup[offset].LocalName}", writable: false, order);
                }
                AddCheckboxGroup(checkboxGroup, blockPath, SuggestGroupName(blocks, blockIndex), result.Candidates, state, ref order);
            }
            else if (block is Wp.Table table)
            {
                var chapter = FindChapter(chapters, blockIndex);
                ScanTable(
                    table,
                    blockPath,
                    $"t{blockIndex}",
                    FindTableTitle(body, blockIndex, chapter),
                    result.Candidates,
                    state,
                    ref order);
            }
            else
            {
                ScanElement(block, blockPath, result.Candidates, state, ref order);
            }

            var blockChapter = FindChapter(chapters, blockIndex);
            for (var index = firstCandidate; index < result.Candidates.Count; index += 1)
            {
                result.Candidates[index].ChapterName = Optional(Limit(blockChapter?.Title ?? "", 120));
                result.Candidates[index].Chapter = blockChapter;
            }
            for (var index = firstParagraph; index < state.Paragraphs.Count; index += 1)
            {
                state.Paragraphs[index].ChapterName = Optional(Limit(blockChapter?.Title ?? "", 120));
                state.Paragraphs[index].Chapter = blockChapter;
            }
            blockIndex += Math.Max(0, checkboxGroup.Count - 1);
        }

        BuildStructureContexts(result);
        result.Paragraphs = state.Paragraphs;
        result.ChapterRanges = chapters;
        result.Chapters = BuildScannedChapterSummaries(blocks, result);
        return result;
    }

    /// <summary>汇总各抽章范围的默认标题段、表格存在性、候选数与实质正文段落数，客观标出纯标题空壳章。</summary>
    static List<TemplateScannedChapterSummary> BuildScannedChapterSummaries(
        IReadOnlyList<OpenXmlElement> blocks,
        TemplateFieldCandidateFile scan)
    {
        var summaries = new List<TemplateScannedChapterSummary>(scan.ChapterRanges.Count);
        foreach (var chapter in scan.ChapterRanges)
        {
            var defaultHeading = TemplateHeadings.FindDefault(scan, chapter, []);
            var hasTable = false;
            var end = Math.Min(chapter.EndBlock, blocks.Count);
            for (var index = chapter.StartBlock; index < end; index += 1)
            {
                if (blocks[index] is Wp.Table || blocks[index].Descendants<Wp.Table>().Any())
                {
                    hasTable = true;
                    break;
                }
            }
            var candidateCount = scan.Candidates.Count(item => ReferenceEquals(item.Chapter, chapter));
            var headingIndex = defaultHeading is null
                ? -1
                : scan.Paragraphs.FindIndex(entry => ReferenceEquals(entry, defaultHeading));
            var bodyParagraphCount = 0;
            for (var index = 0; index < scan.Paragraphs.Count; index += 1)
            {
                var entry = scan.Paragraphs[index];
                if (!ReferenceEquals(entry.Chapter, chapter) || ReferenceEquals(entry, defaultHeading)) continue;
                var beforeHeading = headingIndex >= 0 && index < headingIndex;
                if (IsSubstantiveBodyParagraph(entry, beforeHeading)) bodyParagraphCount += 1;
            }
            summaries.Add(new TemplateScannedChapterSummary
            {
                Id = chapter.Id,
                Title = chapter.Title,
                AutoFill = chapter.AutoFill,
                RulePage = chapter.RulePage,
                Orientation = chapter.Orientation,
                StartBlock = chapter.StartBlock,
                EndBlock = chapter.EndBlock,
                DefaultHeadingLocator = defaultHeading?.Locator,
                HasTable = hasTable,
                CandidateCount = candidateCount,
                BodyParagraphCount = bodyParagraphCount,
                HasBodyContent = hasTable || candidateCount > 0 || bodyParagraphCount > 0,
            });
        }
        return summaries;
    }

    /// <summary>判断除标题段外的段落是否为实质表单正文（排除位于默认标题段之前的简短前置引子行）。</summary>
    static bool IsSubstantiveBodyParagraph(TemplateParagraphEntry entry, bool beforeHeading)
    {
        var normalized = WordWorkspace.Normalize(entry.Text);
        if (normalized.Length == 0) return false;
        if (beforeHeading
            && normalized.Length <= 20
            && normalized.IndexOfAny(['。', '；', ';', '！', '？', '!', '?']) < 0)
        {
            return false;
        }
        return true;
    }

    /// <summary>一次扫描的累积状态：已用的候选 id 和遍历到的段落。</summary>
    sealed class ScanState
    {
        public HashSet<string> Seen { get; } = new(StringComparer.Ordinal);
        public List<TemplateParagraphEntry> Paragraphs { get; } = [];
    }

    /// <summary>登记遍历到的段落；可写段落记纯文字（与候选偏移同一口径），其余记显示文字。</summary>
    static void RegisterParagraph(ScanState state, Wp.Paragraph paragraph, string path, bool writable, int order, Wp.Paragraph? fallback = null)
    {
        state.Paragraphs.Add(new TemplateParagraphEntry
        {
            Locator = ToLocator(path),
            Location = path,
            Paragraph = paragraph,
            Text = writable ? ReadParagraphText(paragraph) : WordWorkspace.Normalize(paragraph.InnerText ?? ""),
            BreakOffsets = writable ? ReadBreakOffsets(paragraph) : [],
            Writable = writable,
            Fallback = fallback,
            InTextBox = path.Contains("/txbx/", StringComparison.Ordinal),
            OrderKey = order,
        });
    }

    static readonly Regex LocatorPartPattern = new(
        @"^body/(?<body>\d+):\w+|/row/(?<row>\d+)/cell/(?<cell>\d+)|/p/(?<para>\d+):\w+|/content/(?<content>\d+):\w+|/txbx/(?<box>\d+)|/(?<child>\d+):\w+",
        PatternOptions);

    /// <summary>
    /// 把内部位置路径压缩成模版正文中的定位号：b 正文块号，.r/.c 表格行号和第几个单元格，.p 单元格内第几段，
    /// .s 内容控件内第几块，.x 文本框，.n 其他容器内第几个子元素；除块号外均从 1 起。
    /// </summary>
    internal static string ToLocator(string path)
    {
        return LocatorPartPattern.Replace(path, match =>
        {
            static int Next(Group group) => int.Parse(group.Value, System.Globalization.CultureInfo.InvariantCulture) + 1;
            if (match.Groups["body"].Success) return $"b{match.Groups["body"].Value}";
            if (match.Groups["row"].Success) return $".r{Next(match.Groups["row"])}.c{Next(match.Groups["cell"])}";
            if (match.Groups["para"].Success) return $".p{Next(match.Groups["para"])}";
            if (match.Groups["content"].Success) return $".s{Next(match.Groups["content"])}";
            if (match.Groups["box"].Success) return $".x{Next(match.Groups["box"])}";
            return $".n{Next(match.Groups["child"])}";
        });
    }

    static void ScanElement(
        OpenXmlElement element,
        string path,
        List<TemplateFieldCandidate> candidates,
        ScanState state,
        ref int order)
    {
        if (element is Wp.SdtRun runControl)
        {
            ScanExistingControl(runControl, path, candidates, state, ref order);
            return;
        }

        if (element is Wp.SdtBlock blockControl)
        {
            // 已填写固定内容的块级控件不作为候选，继续扫描其中的正文。
            if (!ScanExistingControl(blockControl, path, candidates, state, ref order) && blockControl.SdtContentBlock is { } content)
            {
                ScanChildren(content.ChildElements.ToList(), $"{path}/content", candidates, state, ref order);
            }
            return;
        }

        if (element is Wp.SdtCell or Wp.SdtRow)
        {
            return;
        }

        if (element is Wp.Paragraph paragraph)
        {
            ScanParagraph(paragraph, path, candidates, state, ref order);
            return;
        }

        if (element is Wp.Table table)
        {
            ScanTable(table, path, TableIdFromPath(path), null, candidates, state, ref order);
            return;
        }

        ScanChildren(element.ChildElements.ToList(), path, candidates, state, ref order);
    }

    static void ScanChildren(
        IReadOnlyList<OpenXmlElement> children,
        string path,
        List<TemplateFieldCandidate> candidates,
        ScanState state,
        ref int order)
    {
        for (var index = 0; index < children.Count; index += 1)
        {
            var child = children[index];
            var childPath = $"{path}/{index}:{child.LocalName}";
            var checkboxGroup = CollectCheckboxParagraphs(children, index);
            if (checkboxGroup.Count >= 2)
            {
                for (var offset = 0; offset < checkboxGroup.Count; offset += 1)
                {
                    RegisterParagraph(state, checkboxGroup[offset], $"{path}/{index + offset}:{checkboxGroup[offset].LocalName}", writable: false, order);
                }
                AddCheckboxGroup(checkboxGroup, childPath, SuggestGroupName(children, index), candidates, state, ref order);
                index += checkboxGroup.Count - 1;
                continue;
            }
            ScanElement(child, childPath, candidates, state, ref order);
        }
    }

    static void ScanTable(
        Wp.Table table,
        string path,
        string tableId,
        string? tableTitle,
        List<TemplateFieldCandidate> candidates,
        ScanState state,
        ref int order)
    {
        var rows = BuildTableRows(table);
        var columnCount = Math.Max(
            table.GetFirstChild<Wp.TableGrid>()?.Elements<Wp.GridColumn>().Count() ?? 0,
            rows.SelectMany(item => item.Cells).Select(item => item.ColumnStart + item.ColumnSpan).DefaultIfEmpty(0).Max());
        var activeHeaders = new string?[columnCount];
        string? groupTitle = null;
        var mayInferHeader = true;
        var previousWasHeader = false;

        foreach (var row in rows)
        {
            var isFullWidthText = TryReadFullWidthText(row, columnCount, out var fullWidthText);
            var isGroup = isFullWidthText && IsGroupTitle(fullWidthText);
            var explicitHeader = HasExplicitTableHeader(row.Row);
            var isHeader = !isGroup && (explicitHeader || mayInferHeader && IsHeaderShaped(row, columnCount));

            if (isGroup)
            {
                groupTitle = Optional(Limit(fullWidthText, 120));
                mayInferHeader = true;
                previousWasHeader = false;
            }
            else if (isHeader)
            {
                if (!previousWasHeader)
                {
                    Array.Clear(activeHeaders);
                }
                MergeColumnHeaders(activeHeaders, row);
                mayInferHeader = false;
                previousWasHeader = true;
            }
            else
            {
                mayInferHeader = false;
                previousWasHeader = false;
            }

            var rowTexts = row.Cells.Select(item => ReadCellText(item.Cell)).ToList();
            foreach (var cellInfo in row.Cells)
            {
                var cell = cellInfo.Cell;
                var cellPath = $"{path}/row/{row.RowIndex}/cell/{cellInfo.CellIndex}";
                var firstCandidate = candidates.Count;
                var firstParagraph = state.Paragraphs.Count;
                var rowContext = BuildCellContext(row, cellInfo);
                var columnHeader = ReadColumnHeader(activeHeaders, cellInfo.ColumnStart, cellInfo.ColumnSpan);
                var cellLabel = FindCellLabel(row, cellInfo, columnHeader);
                var cellName = CleanName(SplitLabelHint(cellLabel).Core);
                var paragraphs = cell.Elements<Wp.Paragraph>().ToList();
                var cellText = rowTexts[cellInfo.CellIndex];
                ScanChildren(paragraphs, $"{cellPath}/p", candidates, state, ref order);

                if (IsSimpleEmptyCell(cell, cellText))
                {
                    var targetParagraph = paragraphs.FirstOrDefault();
                    if (targetParagraph is not null)
                    {
                        AddCandidate(
                            candidates,
                            state,
                            ref order,
                            kind: TemplateFieldKinds.EmptyTableCell,
                            location: $"{cellPath}/p/0",
                            text: "",
                            context: rowContext,
                            suggestedName: cellName,
                            target: targetParagraph,
                            start: 0,
                            length: 0);
                    }
                }
                else if (!isHeader
                    && !isGroup
                    && candidates.Count == firstCandidate
                    && IsSimpleSingleParagraphCell(cell, paragraphs))
                {
                    var isEllipsis = EllipsisCellPattern.IsMatch(cellText);
                    var isEmptyRowSequenceNumber = !isEllipsis
                        && columnCount >= 3
                        && row.Cells.Count >= 3
                        && PureNumberPattern.IsMatch(cellText)
                        && row.Cells.All(other =>
                            ReferenceEquals(other, cellInfo)
                            || rowTexts[other.CellIndex].Length == 0
                            || EllipsisCellPattern.IsMatch(rowTexts[other.CellIndex]));
                    if (isEllipsis || isEmptyRowSequenceNumber)
                    {
                        var targetParagraph = paragraphs[0];
                        var rawText = ReadParagraphText(targetParagraph);
                        if (rawText.Length > 0)
                        {
                            AddCandidate(
                                candidates,
                                state,
                                ref order,
                                kind: TemplateFieldKinds.TextPlaceholder,
                                location: $"{cellPath}/p/0:p",
                                text: rawText,
                                context: BuildMarkedContext(rawText, 0, rawText.Length),
                                suggestedName: cellName,
                                target: targetParagraph,
                                start: 0,
                                length: rawText.Length);
                        }
                    }
                }

                for (var index = firstCandidate; index < candidates.Count; index += 1)
                {
                    var candidate = candidates[index];
                    // 同行信息只补充到输出，不参与稳定 candidate_id。
                    candidate.Context = Optional(MergeCellContext(rowContext, candidate.Context));
                    candidate.SuggestedName ??= Optional(Limit(cellName, 80));
                    candidate.TableTitle = Optional(Limit(tableTitle ?? "", 120));
                    candidate.ColumnHeader = Optional(Limit(columnHeader, 120));
                    candidate.GroupTitle = groupTitle;
                    candidate.TableId = tableId;
                    candidate.RowNumber = row.RowIndex + 1;
                    candidate.ColumnNumber = cellInfo.ColumnStart + 1;
                    candidate.OutputLocation = null;
                }
                // 单元格段落的表格信息与该格候选一致，补充位置据此继承。
                for (var index = firstParagraph; index < state.Paragraphs.Count; index += 1)
                {
                    var entry = state.Paragraphs[index];
                    entry.CellContext = Optional(rowContext);
                    entry.TableTitle = Optional(Limit(tableTitle ?? "", 120));
                    entry.ColumnHeader = Optional(Limit(columnHeader, 120));
                    entry.GroupTitle = groupTitle;
                    entry.TableId = tableId;
                    entry.RowNumber = row.RowIndex + 1;
                    entry.ColumnNumber = cellInfo.ColumnStart + 1;
                }
            }
        }
    }

    /// <summary>键值表取紧邻左侧标签，清单表取列头；都没有时取同行更左侧的标签。</summary>
    static string FindCellLabel(TableRowInfo row, TableCellInfo self, string columnHeader)
    {
        var leftCells = row.Cells
            .Where(item => item.ColumnStart + item.ColumnSpan <= self.ColumnStart)
            .OrderByDescending(item => item.ColumnStart)
            .ToList();
        var adjacent = leftCells.FirstOrDefault();
        if (adjacent is not null
            && adjacent.ColumnStart + adjacent.ColumnSpan == self.ColumnStart
            && IsLabelText(adjacent.Text))
        {
            return adjacent.Text;
        }
        if (columnHeader.Length > 0) return columnHeader;
        return leftCells.FirstOrDefault(item => IsLabelText(item.Text))?.Text ?? "";
    }

    static bool IsLabelText(string text)
    {
        return text.Length is > 0 and <= 40
            && !PlaceholderPattern.IsMatch(text)
            && !CheckboxOptionPattern.IsMatch(text)
            && !PureNumberPattern.IsMatch(text)
            && !EllipsisCellPattern.IsMatch(text);
    }

    /// <summary>校验抽章阶段记录的目标正文范围，保持原顺序供扫描定位。</summary>
    static List<TemplateChapterRange> NormalizeChapterRanges(
        IReadOnlyList<TemplateChapterRange>? chapterRanges,
        int blockCount)
    {
        var result = new List<TemplateChapterRange>();
        var previousEnd = 0;
        foreach (var item in chapterRanges ?? [])
        {
            var title = (item.Title ?? "").Trim();
            if (title.Length == 0
                || item.StartBlock < 0
                || item.EndBlock <= item.StartBlock
                || item.EndBlock > blockCount
                || result.Count > 0 && item.StartBlock < previousEnd)
            {
                throw new InvalidOperationException("投标模版章节范围文件无效");
            }

            result.Add(new TemplateChapterRange
            {
                Id = Optional(item.Id),
                Title = title,
                AutoFill = item.AutoFill,
                RulePage = item.RulePage,
                Orientation = Optional(item.Orientation),
                StartBlock = item.StartBlock,
                EndBlock = item.EndBlock,
            });
            previousEnd = item.EndBlock;
        }
        return result;
    }

    static TemplateChapterRange? FindChapter(IReadOnlyList<TemplateChapterRange> chapters, int blockIndex)
    {
        return chapters.FirstOrDefault(item => blockIndex >= item.StartBlock && blockIndex < item.EndBlock);
    }

    /// <summary>只采用紧邻表前的 Word 标题样式段落作为表题（排除与章标题同名），不做关键词猜测。</summary>
    static string? FindTableTitle(
        Wp.Body body,
        int tableBlockIndex,
        TemplateChapterRange? chapter)
    {
        var lowerBound = chapter?.StartBlock ?? 0;
        for (var index = tableBlockIndex - 1; index >= lowerBound; index -= 1)
        {
            var block = body.ChildElements[index];
            if (block is Wp.Table) break;
            if (block is not Wp.Paragraph paragraph) continue;
            var text = WordWorkspace.Normalize(paragraph.InnerText ?? "");
            if (text.Length == 0) continue;
            if (IsHeadingParagraph(paragraph)
                && !string.Equals(text, WordWorkspace.Normalize(chapter?.Title ?? ""), StringComparison.Ordinal))
            {
                return Limit(text, 120);
            }
            break;
        }
        return null;
    }

    static bool IsHeadingParagraph(Wp.Paragraph paragraph)
    {
        var outlineLevel = paragraph.ParagraphProperties?.OutlineLevel?.Val?.Value;
        if (outlineLevel is not null && outlineLevel.Value < 9) return true;
        var styleId = paragraph.ParagraphProperties?.ParagraphStyleId?.Val?.Value ?? "";
        return styleId.StartsWith("Heading", StringComparison.OrdinalIgnoreCase)
            || styleId.StartsWith("标题", StringComparison.Ordinal);
    }

    static bool IsGroupTitle(string value)
    {
        var text = WordWorkspace.Normalize(value);
        var isNumbered = NumberedGroupPattern.IsMatch(text);
        var sentenceText = isNumbered ? text.TrimEnd('：', ':') : text;
        if (text.Length is 0 or > 80 || SentenceLikePattern.IsMatch(sentenceText)) return false;
        return text.Length <= 30 || isNumbered;
    }

    /// <summary>把物理单元格映射到 Word 表格逻辑网格，跨列单元格占用连续逻辑列。</summary>
    internal static List<TableRowInfo> BuildTableRows(Wp.Table table)
    {
        var result = new List<TableRowInfo>();
        var rows = table.Elements<Wp.TableRow>().ToList();
        for (var rowIndex = 0; rowIndex < rows.Count; rowIndex += 1)
        {
            var row = rows[rowIndex];
            var column = row.TableRowProperties?.GetFirstChild<Wp.GridBefore>()?.Val?.Value ?? 0;
            var cells = new List<TableCellInfo>();
            var physicalCells = row.Elements<Wp.TableCell>().ToList();
            for (var cellIndex = 0; cellIndex < physicalCells.Count; cellIndex += 1)
            {
                var cell = physicalCells[cellIndex];
                var span = Math.Max(1, cell.TableCellProperties?.GridSpan?.Val?.Value ?? 1);
                cells.Add(new TableCellInfo(
                    cell,
                    cellIndex,
                    column,
                    span,
                    WordWorkspace.Normalize(cell.InnerText ?? "")));
                column += span;
            }
            result.Add(new TableRowInfo(row, rowIndex, cells));
        }
        return result;
    }

    static bool TryReadFullWidthText(TableRowInfo row, int columnCount, out string text)
    {
        text = "";
        if (columnCount <= 0) return false;
        var nonEmpty = row.Cells.Where(item => item.Text.Length > 0).ToList();
        if (nonEmpty.Count != 1) return false;
        var cell = nonEmpty[0];
        if (cell.ColumnStart != 0 || cell.ColumnSpan < columnCount) return false;
        text = cell.Text;
        return true;
    }

    static bool HasExplicitTableHeader(Wp.TableRow row)
    {
        return row.TableRowProperties?.GetFirstChild<Wp.TableHeader>() is not null;
    }

    /// <summary>保守识别三列以上表格起始处或分组后的短文本表头行。</summary>
    static bool IsHeaderShaped(TableRowInfo row, int columnCount)
    {
        if (columnCount <= 2) return false;
        var nonEmpty = row.Cells.Where(item => item.Text.Length > 0).ToList();
        if (nonEmpty.Count < 3
            || nonEmpty.Any(item => item.Text.Length > 30
                || SentenceLikePattern.IsMatch(item.Text)
                || PlaceholderPattern.IsMatch(item.Text)))
        {
            return false;
        }
        var coveredColumns = nonEmpty.Sum(item => item.ColumnSpan);
        var formattedCells = nonEmpty.Count(HasHeaderFormatting);
        return coveredColumns >= Math.Max(3, (int)Math.Ceiling(columnCount * 0.6))
            && formattedCells >= (int)Math.Ceiling(nonEmpty.Count * 0.6);
    }

    /// <summary>读取单元格直接格式，只把明显的表头视觉特征作为推断依据。</summary>
    static bool HasHeaderFormatting(TableCellInfo cell)
    {
        var centered = cell.Cell.Elements<Wp.Paragraph>().Any(paragraph =>
            paragraph.ParagraphProperties?.Justification?.Val?.Value == Wp.JustificationValues.Center);
        var bold = cell.Cell.Descendants<Wp.Run>().Any(run =>
            run.RunProperties?.Bold is { } value && (value.Val is null || value.Val.Value));
        var fill = cell.Cell.TableCellProperties?.GetFirstChild<Wp.Shading>()?.Fill?.Value ?? "";
        var shaded = fill.Length > 0
            && !string.Equals(fill, "auto", StringComparison.OrdinalIgnoreCase)
            && !string.Equals(fill, "FFFFFF", StringComparison.OrdinalIgnoreCase);
        return centered || bold || shaded;
    }

    static void MergeColumnHeaders(string?[] headers, TableRowInfo row)
    {
        foreach (var cell in row.Cells.Where(item => item.Text.Length > 0))
        {
            var end = Math.Min(headers.Length, cell.ColumnStart + cell.ColumnSpan);
            for (var column = Math.Max(0, cell.ColumnStart); column < end; column += 1)
            {
                var current = headers[column];
                if (current is null)
                {
                    headers[column] = cell.Text;
                }
                else if (!current.Split(" / ", StringSplitOptions.None).Contains(cell.Text, StringComparer.Ordinal))
                {
                    headers[column] = $"{current} / {cell.Text}";
                }
            }
        }
    }

    static string ReadColumnHeader(string?[] headers, int columnStart, int columnSpan)
    {
        if (headers.Length == 0 || columnStart >= headers.Length) return "";
        var end = Math.Min(headers.Length, columnStart + columnSpan);
        return string.Join(
            " / ",
            headers[Math.Max(0, columnStart)..end]
                .Where(item => !string.IsNullOrWhiteSpace(item))
                .Distinct(StringComparer.Ordinal));
    }

    /// <summary>相同章节、表格、列和分组只写一次，候选通过 context_id 引用。</summary>
    static void BuildStructureContexts(TemplateFieldCandidateFile result)
    {
        var ids = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var candidate in result.Candidates)
        {
            if (candidate.ChapterName is null
                && candidate.TableTitle is null
                && candidate.ColumnHeader is null
                && candidate.GroupTitle is null)
            {
                continue;
            }

            var key = $"{candidate.ChapterName}\u0000{candidate.TableTitle}\u0000{candidate.ColumnHeader}\u0000{candidate.GroupTitle}";
            if (!ids.TryGetValue(key, out var contextId))
            {
                contextId = $"ctx_{result.Contexts.Count + 1:D4}";
                ids[key] = contextId;
                result.Contexts.Add(new TemplateFieldStructureContext
                {
                    ContextId = contextId,
                    ChapterName = candidate.ChapterName,
                    TableTitle = candidate.TableTitle,
                    ColumnHeader = candidate.ColumnHeader,
                    GroupTitle = candidate.GroupTitle,
                });
            }
            candidate.StructureContextId = contextId;
        }
    }

    /// <summary>只把显示占位、内容为空或已带易标字段标识的控件作为候选；返回是否已作为候选。</summary>
    static bool ScanExistingControl(
        OpenXmlElement control,
        string path,
        List<TemplateFieldCandidate> candidates,
        ScanState state,
        ref int order)
    {
        var properties = control switch
        {
            Wp.SdtRun run => run.SdtProperties,
            Wp.SdtBlock block => block.SdtProperties,
            _ => null,
        };
        var name = properties?.GetFirstChild<Wp.SdtAlias>()?.Val?.Value?.Trim() ?? "";
        var tag = properties?.GetFirstChild<Wp.Tag>()?.Val?.Value ?? "";
        var showingPlaceholder = properties?.GetFirstChild<Wp.ShowingPlaceholder>() is not null;
        var controlText = WordWorkspace.Normalize(control.InnerText ?? "");
        if (controlText.Length > 0
            && !showingPlaceholder
            && !tag.StartsWith(TemplateFieldSdtWriter.TagPrefix, StringComparison.Ordinal))
        {
            return false;
        }

        AddCandidate(
            candidates,
            state,
            ref order,
            kind: TemplateFieldKinds.ExistingControl,
            location: path,
            text: controlText,
            context: Limit(controlText, 200),
            suggestedName: name.Length > 0 ? name : SuggestName(controlText),
            target: control,
            start: 0,
            length: 0);
        return true;
    }

    static void ScanParagraph(
        Wp.Paragraph paragraph,
        string path,
        List<TemplateFieldCandidate> candidates,
        ScanState state,
        ref int order,
        Wp.Paragraph? fallback = null)
    {
        var existingControls = paragraph.Descendants<Wp.SdtRun>()
            .Where(item => ReferenceEquals(item.Ancestors<Wp.Paragraph>().FirstOrDefault(), paragraph))
            .ToList();
        // 宿主段落先登记，文本框段落随后，模版正文按版式顺序列出。
        RegisterParagraph(state, paragraph, path, writable: existingControls.Count == 0 && IsSimpleParagraph(paragraph), order, fallback);
        ScanTextBoxes(paragraph, path, candidates, state, ref order);
        if (existingControls.Count > 0)
        {
            for (var index = 0; index < existingControls.Count; index += 1)
            {
                ScanExistingControl(existingControls[index], $"{path}/sdt/{index}", candidates, state, ref order);
            }
            return;
        }

        if (!IsSimpleParagraph(paragraph)) return;
        var text = ReadParagraphText(paragraph);
        if (text.Length == 0)
        {
            return;
        }

        foreach (var hit in FindParagraphCandidates(text, ReadUnderlineMap(paragraph, text.Length)))
        {
            AddCandidate(
                candidates,
                state,
                ref order,
                kind: hit.Kind,
                location: path,
                text: text.Substring(hit.Start, hit.Length),
                context: BuildMarkedContext(text, hit.Start, hit.Length),
                suggestedName: hit.Name,
                target: paragraph,
                start: hit.Start,
                length: hit.Length,
                options: hit.Options,
                fallback: fallback);
        }
    }

    /// <summary>扫描文本框段落；mc:AlternateContent 只扫 Choice，并记录 Fallback 中同文段落供写入时同步。</summary>
    static void ScanTextBoxes(
        Wp.Paragraph paragraph,
        string path,
        List<TemplateFieldCandidate> candidates,
        ScanState state,
        ref int order)
    {
        var boxes = new List<(Wp.Paragraph Paragraph, Wp.Paragraph? Fallback)>();
        foreach (var alternate in paragraph.Descendants<AlternateContent>().Where(item => !item.Ancestors<AlternateContent>().Any()))
        {
            var choice = alternate.GetFirstChild<AlternateContentChoice>();
            if (choice is null) continue;
            var choiceParagraphs = ReadTextBoxParagraphs(choice);
            var fallbackParagraphs = alternate.GetFirstChild<AlternateContentFallback>() is { } fallbackRoot
                ? ReadTextBoxParagraphs(fallbackRoot)
                : [];
            var paired = fallbackParagraphs.Count == choiceParagraphs.Count;
            for (var index = 0; index < choiceParagraphs.Count; index += 1)
            {
                var candidate = paired ? fallbackParagraphs[index] : null;
                var sameText = candidate is not null
                    && IsSimpleParagraph(candidate)
                    && string.Equals(ReadParagraphText(candidate), ReadParagraphText(choiceParagraphs[index]), StringComparison.Ordinal);
                boxes.Add((choiceParagraphs[index], sameText ? candidate : null));
            }
        }

        foreach (var content in paragraph.Descendants<Wp.TextBoxContent>().Where(item => !item.Ancestors<AlternateContent>().Any()))
        {
            boxes.AddRange(content.Elements<Wp.Paragraph>().Select(item => (item, (Wp.Paragraph?)null)));
        }

        for (var index = 0; index < boxes.Count; index += 1)
        {
            ScanParagraph(boxes[index].Paragraph, $"{path}/txbx/{index}", candidates, state, ref order, boxes[index].Fallback);
        }
    }

    static List<Wp.Paragraph> ReadTextBoxParagraphs(OpenXmlElement root)
    {
        return root.Descendants<Wp.TextBoxContent>()
            .Where(item => !item.Ancestors<Wp.TextBoxContent>().Any())
            .SelectMany(item => item.Elements<Wp.Paragraph>())
            .ToList();
    }

    /// <summary>按优先级识别段落内的通用格式候选，后识别的类型不与已识别范围重叠。</summary>
    static List<ParagraphHit> FindParagraphCandidates(string text, bool[] underlined)
    {
        var hits = new List<ParagraphHit>();
        bool Overlaps(int start, int length) => hits.Any(hit => RangesOverlap(hit.Start, hit.Length, start, length));
        void AddBlank(string kind, int start, int length, string? name = null, bool keepBrackets = false)
        {
            if (Overlaps(start, length)) return;
            var suggestedName = name ?? SuggestBlankName(text, start, length);
            // 空括号保留左右括号，字段只占括号内部；名称仍按整个括号前后的文字判断。
            if (keepBrackets) (start, length) = (start + 1, length - 2);
            hits.Add(new ParagraphHit(kind, start, length, suggestedName));
        }

        foreach (Match match in PlaceholderPattern.Matches(text))
        {
            var explicitName = ExplicitNamePattern.Match(match.Value).Groups["name"].Value.Trim();
            AddBlank(
                TemplateFieldKinds.TextPlaceholder,
                match.Index,
                match.Length,
                explicitName.Length > 0 ? CleanName(explicitName) : null,
                keepBrackets: match.Value[0] is '（' or '(');
        }

        foreach (Match match in BracketHintPattern.Matches(text))
        {
            var hint = match.Groups["hint"].Value;
            if (!IsUnderlined(underlined, match.Index, match.Length) || !IsUnderlinedBracketHint(hint)) continue;
            var start = match.Index;
            var end = match.Index + match.Length;
            while (start > 0 && underlined[start - 1] && IsBlankChar(text[start - 1])) start -= 1;
            while (end < text.Length && underlined[end] && IsBlankChar(text[end])) end += 1;
            AddBlank(TemplateFieldKinds.HintPlaceholder, start, end - start, CleanName(hint));
        }

        var spacedLabel = SpacedLabelPrefixPattern.Match(text);
        foreach (var blank in FindUnderlinedWhitespace(underlined, text))
        {
            // 分散对齐标签（如“地    址：”）字间夹的对齐空白不是填空位，跳过。
            if (spacedLabel.Success && blank.Start + blank.Length <= spacedLabel.Length) continue;
            AddBlank(TemplateFieldKinds.UnderlinedSpace, blank.Start, blank.Length);
        }

        var gap = BlankGapPattern.Match(text);
        if (gap.Success)
        {
            var start = gap.Groups["gap"].Index;
            if (!hits.Any(hit => hit.Start >= start))
            {
                AddBlank(TemplateFieldKinds.BlankGap, start, gap.Groups["gap"].Length, CleanName(gap.Groups["label"].Value));
            }
        }

        foreach (Match match in DateGapPattern.Matches(text))
        {
            foreach (var unit in new[] { "y", "m", "d" })
            {
                var group = match.Groups[unit];
                AddBlank(TemplateFieldKinds.BlankGap, group.Index, group.Length);
            }
        }

        var boxes = CheckboxOptionPattern.Matches(text).Cast<Match>().ToList();
        var options = boxes.Select(item => TrimOption(item.Groups["option"].Value)).Where(item => item.Length > 0).ToList();
        if (options.Count >= 2)
        {
            var start = boxes[0].Index;
            var lastOption = boxes[^1].Groups["option"];
            var end = lastOption.Index + lastOption.Value.TrimEnd().Length;
            if (!Overlaps(start, end - start))
            {
                hits.Add(new ParagraphHit(TemplateFieldKinds.CheckboxGroup, start, end - start, SuggestName(text[..start]), options));
            }
        }

        var trailing = TrailingLabelPattern.Match(text);
        if (trailing.Success && IsAfterLabel(text, trailing) && !Overlaps(text.Length, 0))
        {
            var label = trailing.Groups["label"].Value.Trim();
            hits.Add(new ParagraphHit(TemplateFieldKinds.AfterLabel, text.Length, 0, CleanName(label)));
        }
        else if (spacedLabel.Success
            && text[spacedLabel.Length..].Trim().Length == 0
            && !hits.Any(hit => hit.Start >= spacedLabel.Length)
            && !Overlaps(text.Length, 0))
        {
            var compactLabel = Regex.Replace(spacedLabel.Groups["label"].Value, @"[ 　\t]+", "");
            hits.Add(new ParagraphHit(TemplateFieldKinds.AfterLabel, text.Length, 0, CleanName(compactLabel)));
        }

        return hits.OrderBy(hit => hit.Start).ThenBy(hit => hit.Length).ToList();
    }

    internal static bool RangesOverlap(int firstStart, int firstLength, int secondStart, int secondLength)
    {
        if (firstLength == 0 && secondLength == 0) return firstStart == secondStart;
        if (firstLength == 0) return firstStart > secondStart && firstStart < secondStart + secondLength;
        if (secondLength == 0) return secondStart > firstStart && secondStart < firstStart + firstLength;
        return firstStart < secondStart + secondLength && secondStart < firstStart + firstLength;
    }

    /// <summary>带下划线的短括号内容作为纯格式占位时，排除空内容和内含连续空白。</summary>
    static bool IsUnderlinedBracketHint(string hint)
    {
        return hint.Trim().Length > 0 && !InnerBlankPattern.IsMatch(hint);
    }

    /// <summary>长标签或完整句子结尾后的冒号不视为待填标签。</summary>
    static bool IsAfterLabel(string text, Match trailing)
    {
        var label = trailing.Groups["label"].Value.Trim();
        if (label.Length > 12) return false;
        var before = text[..trailing.Index].TrimEnd();
        var endsWithSentence = before.Length > 0 && before[^1] is '。' or '！' or '？' or '!' or '?';
        return !(endsWithSentence && label.Length > 6);
    }

    static bool[] ReadUnderlineMap(Wp.Paragraph paragraph, int length)
    {
        var result = new bool[length];
        var offset = 0;
        foreach (var run in paragraph.Elements<Wp.Run>())
        {
            var runLength = RunText(run).Length;
            var underline = run.RunProperties?.Underline;
            if (underline is not null && underline.Val?.Value != Wp.UnderlineValues.None)
            {
                for (var index = offset; index < Math.Min(length, offset + runLength); index += 1)
                {
                    result[index] = true;
                }
            }
            offset += runLength;
        }
        return result;
    }

    static bool IsUnderlined(bool[] underlined, int start, int length)
    {
        for (var index = start; index < start + length; index += 1)
        {
            if (index >= underlined.Length || !underlined[index]) return false;
        }
        return length > 0;
    }

    static bool IsBlankChar(char value)
    {
        return value == '　' || char.IsWhiteSpace(value);
    }

    internal static bool IsSimpleParagraph(Wp.Paragraph paragraph)
    {
        if (paragraph.Descendants<Wp.FieldChar>().Any()
            || paragraph.Descendants<Wp.FieldCode>().Any()
            || paragraph.Descendants<Wp.Drawing>().Any()
            || paragraph.Descendants<Wp.DeletedRun>().Any()
            || paragraph.Descendants<Wp.InsertedRun>().Any()
            || paragraph.Descendants<Wp.Hyperlink>().Any())
        {
            return false;
        }

        // 书签、校对和权限标记不占文字，写入只按 run 定位，标记留在原处；
        // run 内的制表符按一个字符、换行和分页按零宽参与文字偏移，写入切分 run 时保留（TemplateFieldSdtWriter.SliceRun）。
        if (!paragraph.ChildElements.All(item => item is Wp.ParagraphProperties or Wp.Run
            or Wp.BookmarkStart or Wp.BookmarkEnd or Wp.ProofError or Wp.PermStart or Wp.PermEnd))
        {
            return false;
        }

        return paragraph.Elements<Wp.Run>()
            .All(run => run.ChildElements.All(item => item is Wp.RunProperties or Wp.Text or Wp.LastRenderedPageBreak
                or Wp.TabChar or Wp.Break or Wp.CarriageReturn));
    }

    internal static string ReadParagraphText(Wp.Paragraph paragraph)
    {
        return string.Concat(paragraph.Elements<Wp.Run>().Select(RunText));
    }

    /// <summary>run 的文字：文字原样，制表符记为一个制表符，换行和分页不占字符。候选偏移、写入切分和补充位置都按这一口径。</summary>
    internal static string RunText(Wp.Run run)
    {
        var builder = new StringBuilder();
        foreach (var child in run.ChildElements)
        {
            if (child is Wp.Text text) builder.Append(text.Text);
            else if (child is Wp.TabChar) builder.Append('\t');
        }
        return builder.ToString();
    }

    /// <summary>段内换行和分页所在的文字偏移，供模版正文显示“⏎”。</summary>
    static List<int> ReadBreakOffsets(Wp.Paragraph paragraph) => ReadBreaks(paragraph).Select(item => item.Offset).ToList();

    /// <summary>段内换行和分页按文档顺序的文字偏移，Page 标出硬分页。</summary>
    static List<(int Offset, bool Page)> ReadBreaks(Wp.Paragraph paragraph)
    {
        var result = new List<(int Offset, bool Page)>();
        var offset = 0;
        foreach (var run in paragraph.Elements<Wp.Run>())
        {
            foreach (var child in run.ChildElements)
            {
                if (child is Wp.Text text) offset += text.Text.Length;
                else if (child is Wp.TabChar) offset += 1;
                else if (child is Wp.Break item) result.Add((offset, item.Type?.Value == Wp.BreakValues.Page));
                else if (child is Wp.CarriageReturn) result.Add((offset, false));
            }
        }
        return result;
    }

    /// <summary>相邻带下划线的空白合并为一个空位，跨 run 也按一个计算。</summary>
    static List<(int Start, int Length)> FindUnderlinedWhitespace(bool[] underlined, string text)
    {
        var result = new List<(int Start, int Length)>();
        var index = 0;
        while (index < text.Length)
        {
            if (!underlined[index] || !IsBlankChar(text[index]))
            {
                index += 1;
                continue;
            }
            var start = index;
            while (index < text.Length && underlined[index] && IsBlankChar(text[index])) index += 1;
            if (index - start >= 2) result.Add((start, index - start));
        }
        return result;
    }

    static List<Wp.Paragraph> CollectCheckboxParagraphs(IReadOnlyList<OpenXmlElement> siblings, int index)
    {
        var group = new List<Wp.Paragraph>();
        for (var cursor = index; cursor < siblings.Count; cursor += 1)
        {
            if (siblings[cursor] is not Wp.Paragraph paragraph || !IsCheckboxOptionParagraph(paragraph)) break;
            group.Add(paragraph);
        }
        return group;
    }

    /// <summary>单独成段、以方框开头且只有一个选项的段落视为勾选项。</summary>
    static bool IsCheckboxOptionParagraph(Wp.Paragraph paragraph)
    {
        if (!IsSimpleParagraph(paragraph)) return false;
        var text = ReadParagraphText(paragraph).Trim();
        return text.Length > 1
            && (text[0] is '□' or '☐')
            && CheckboxOptionPattern.Matches(text).Count == 1;
    }

    static string SuggestGroupName(IReadOnlyList<OpenXmlElement> siblings, int index)
    {
        if (index == 0 || siblings[index - 1] is not Wp.Paragraph previous) return "";
        var label = TrailingLabelPattern.Match(ReadParagraphText(previous));
        return label.Success ? CleanName(label.Groups["label"].Value) : "";
    }

    static void AddCheckboxGroup(
        List<Wp.Paragraph> group,
        string path,
        string name,
        List<TemplateFieldCandidate> candidates,
        ScanState state,
        ref int order)
    {
        var texts = group.Select(item => ReadParagraphText(item).Trim()).ToList();
        AddCandidate(
            candidates,
            state,
            ref order,
            kind: TemplateFieldKinds.CheckboxGroup,
            location: path,
            text: "",
            context: $"【▢{string.Join(" / ", texts)}】",
            suggestedName: name,
            target: group[0],
            start: 0,
            length: 0,
            options: texts.Select(item => TrimOption(item[1..])).Where(item => item.Length > 0).ToList(),
            targetGroup: group);
    }

    internal static string TrimOption(string value)
    {
        return value.Trim().TrimEnd('，', ',', '；', ';', '。', '、').Trim();
    }

    static bool IsSimpleEmptyCell(Wp.TableCell cell, string text)
    {
        if (text.Length > 0) return false;
        return IsSimpleSingleParagraphCell(cell, cell.Elements<Wp.Paragraph>().ToList());
    }

    /// <summary>判断单元格是否为单段简单可写单元格（排除嵌套表、图片、域、已有控件与纵向合并续接格）。</summary>
    static bool IsSimpleSingleParagraphCell(Wp.TableCell cell, List<Wp.Paragraph> paragraphs)
    {
        if (paragraphs.Count != 1) return false;
        if (cell.Elements<Wp.Table>().Any()
            || cell.Descendants<Wp.Drawing>().Any()
            || cell.Descendants<Wp.FieldChar>().Any()
            || cell.Descendants<Wp.SdtElement>().Any())
        {
            return false;
        }

        var merge = cell.TableCellProperties?.VerticalMerge;
        if (merge is not null && merge.Val?.Value != Wp.MergedCellValues.Restart) return false;
        return IsSimpleParagraph(paragraphs[0]);
    }

    static string ReadCellText(Wp.TableCell cell)
    {
        return WordWorkspace.Normalize(string.Join(" ", cell.Elements<Wp.Paragraph>().Select(ReadParagraphText)));
    }

    /// <summary>按网格列列出同行内容，并用【▢第N列】标出当前单元格。</summary>
    static string BuildCellContext(TableRowInfo row, TableCellInfo self)
    {
        var parts = new List<string>();
        foreach (var item in row.Cells.OrderBy(cell => cell.ColumnStart))
        {
            var column = item.ColumnStart + 1;
            if (ReferenceEquals(item, self))
            {
                parts.Add($"【▢第{column}列】");
            }
            else if (item.Text.Length > 0)
            {
                parts.Add($"第{column}列：{Limit(item.Text, CellContextTextLimit)}");
            }
        }
        return Limit(string.Join("；", parts), 240);
    }

    /// <summary>把同行标签放在候选自身内容前，截断时优先保留字段语义。</summary>
    internal static string MergeCellContext(string rowContext, string? candidateContext)
    {
        var ownContext = candidateContext ?? "";
        if (rowContext.Length == 0 || string.Equals(rowContext, ownContext, StringComparison.Ordinal)) return ownContext;
        if (ownContext.Length == 0) return rowContext;
        return Limit($"{rowContext}；{ownContext}", 240);
    }

    /// <summary>在候选位置插入【▢原文】标记，同段多个空位据此区分。</summary>
    internal static string BuildMarkedContext(string text, int start, int length)
    {
        var from = Math.Max(0, start - ContextRadius);
        var to = Math.Min(text.Length, start + length + ContextRadius);
        var target = text.Substring(start, length).Trim();
        return $"{text[from..start]}【▢{target}】{text[(start + length)..to]}".Replace('\t', ' ');
    }

    /// <summary>空位后紧跟年/月/日时取日期表达式前的标签并加单位，其余取空位前的标签。</summary>
    static string SuggestBlankName(string text, int start, int length)
    {
        var after = text[Math.Min(text.Length, start + length)..].TrimStart();
        var unit = after.Length > 0 && after[0] is '年' or '月' or '日' ? after[0].ToString() : "";
        if (unit.Length == 0) return SuggestName(StripTrailingHint(text[..start]));
        var expressionStart = start;
        while (expressionStart > 0 && IsDateExpressionChar(text[expressionStart - 1])) expressionStart -= 1;
        var label = SuggestName(StripTrailingHint(text[..expressionStart]));
        return $"{(label.Length > 0 ? label : "日期")}（{unit}）";
    }

    static bool IsDateExpressionChar(char value)
    {
        return IsBlankChar(value)
            || value is >= '0' and <= '9'
            || value is >= '０' and <= '９'
            || value is '年' or '月';
    }

    static (string Core, string Hint) SplitLabelHint(string label)
    {
        var value = (label ?? "").Trim();
        var hint = TrailingHintPattern.Match(value);
        return hint.Success
            ? (value[..hint.Index].Trim(), hint.Groups["hint"].Value)
            : (value, "");
    }

    static string StripTrailingHint(string value)
    {
        return TrailingHintPattern.Replace(value.TrimEnd(), "");
    }

    static string SuggestName(string context)
    {
        var value = WordWorkspace.Normalize(context);
        var explicitName = ExplicitNamePattern.Match(value).Groups["name"].Value.Trim();
        if (explicitName.Length > 0) return CleanName(explicitName);
        var spaced = SpacedLabelPrefixPattern.Match(value);
        if (spaced.Success && spaced.Length == value.Length)
        {
            return CleanName(Regex.Replace(spaced.Groups["label"].Value, @"[ 　\t]+", ""));
        }
        var label = TrailingLabelPattern.Match(value).Groups["label"].Value.Trim();
        if (label.Length > 0) return TakeUnclosedBracketText(CleanName(label));
        var pieces = Regex.Split(value, @"[：:；;，,。\s]+", RegexOptions.CultureInvariant)
            .Select(CleanName)
            .Where(item => item.Length >= 2 && item.Length <= 30)
            .ToList();
        return TakeUnclosedBracketText(pieces.LastOrDefault() ?? "");
    }

    /// <summary>“参加（招标编号”“的法定代表人（职务”这类未闭合括号内的文字才是空位标签。</summary>
    static string TakeUnclosedBracketText(string value)
    {
        var open = value.LastIndexOfAny(['（', '(']);
        return open >= 0 && open + 1 < value.Length && value.IndexOfAny(['）', ')'], open) < 0
            ? CleanName(value[(open + 1)..])
            : value;
    }

    static string CleanName(string value)
    {
        return Regex.Replace(value ?? "", @"^[\s（(]*|[\s）)＿_]+$", "").Trim();
    }

    static string TableIdFromPath(string path)
    {
        return $"t{string.Join("_", Regex.Matches(path, @"\d+").Select(item => item.Value))}";
    }

    static void AddCandidate(
        List<TemplateFieldCandidate> candidates,
        ScanState state,
        ref int order,
        string kind,
        string location,
        string text,
        string context,
        string suggestedName,
        OpenXmlElement target,
        int start,
        int length,
        List<string>? options = null,
        List<Wp.Paragraph>? targetGroup = null,
        Wp.Paragraph? fallback = null)
    {
        var identity = $"v2\u0000{location}\u0000{kind}\u0000{start}\u0000{length}\u0000{text}\u0000{context}";
        var candidateId = $"c_{Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(identity)))[..16].ToLowerInvariant()}";
        if (!state.Seen.Add(candidateId)) return;
        candidates.Add(new TemplateFieldCandidate
        {
            CandidateId = candidateId,
            Kind = kind,
            Location = location,
            OutputLocation = location,
            Text = Optional(Limit(text, 120)),
            Context = Optional(Limit(context, 240)),
            SuggestedName = Optional(Limit(suggestedName, 80)),
            Options = options is { Count: > 0 } ? options : null,
            Target = target,
            TargetGroup = targetGroup,
            FallbackTarget = fallback,
            Start = start,
            Length = length,
            Order = order++,
        });
    }

    static string Limit(string value, int maxLength)
    {
        var text = value ?? "";
        return text.Length <= maxLength ? text : text[..maxLength];
    }

    static string? Optional(string? value)
    {
        return string.IsNullOrWhiteSpace(value) ? null : value;
    }

    sealed record ParagraphHit(string Kind, int Start, int Length, string Name, List<string>? Options = null);

    internal sealed record TableRowInfo(Wp.TableRow Row, int RowIndex, List<TableCellInfo> Cells);

    internal sealed record TableCellInfo(
        Wp.TableCell Cell,
        int CellIndex,
        int ColumnStart,
        int ColumnSpan,
        string Text);
}
