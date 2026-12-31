using System.Globalization;
using System.Text.Json;
using AngleSharp.Dom;
using AngleSharp.Html.Parser;
using DocumentFormat.OpenXml;
using DocumentFormat.OpenXml.Packaging;
using Yibiao.OpenXmlHelper.Ooxml;
using A = DocumentFormat.OpenXml.Drawing;
using DW = DocumentFormat.OpenXml.Drawing.Wordprocessing;
using PIC = DocumentFormat.OpenXml.Drawing.Pictures;
using Wps = DocumentFormat.OpenXml.Office2010.Word.DrawingShape;
using Wp = DocumentFormat.OpenXml.Wordprocessing;

namespace Yibiao.OpenXmlHelper.Jobs;

/// <summary>用受限 HTML 和导出格式配置生成可直接预览的 Word 文档。</summary>
static class RestrictedHtmlDocumentRenderer
{
    const string HeadingMarker = "YIBIAOHEADING";
    const string TableCaptionMarker = "YIBIAOTABLECAPTION:";
    const string FigureCaptionMarker = "YIBIAOFIGURECAPTION:";
    const string UnorderedListMarker = "YIBIAOLISTU:";
    const string OrderedListMarker = "YIBIAOLISTO:";

    static readonly IReadOnlyDictionary<string, (double Width, double Height)> PaperSizes =
        new Dictionary<string, (double Width, double Height)>(StringComparer.OrdinalIgnoreCase)
        {
            ["a4"] = (210, 297),
            ["a3"] = (297, 420),
            ["a5"] = (148, 210),
            ["b4"] = (250, 353),
            ["b5"] = (176, 250),
            ["letter"] = (215.9, 279.4),
            ["legal"] = (215.9, 355.6),
            ["16k"] = (184, 260),
        };

    static readonly IReadOnlyDictionary<string, double> ChineseFontSizes =
        new Dictionary<string, double>(StringComparer.Ordinal)
        {
            ["初号"] = 42,
            ["小初"] = 36,
            ["一号"] = 26,
            ["小一"] = 24,
            ["二号"] = 22,
            ["小二"] = 18,
            ["三号"] = 16,
            ["小三"] = 15,
            ["四号"] = 14,
            ["小四"] = 12,
            ["五号"] = 10.5,
            ["小五"] = 9,
            ["六号"] = 7.5,
            ["小六"] = 6.5,
        };

    // 样张 HTML 是常量，配置每变一次就重新解析一遍纯属浪费；只留最近一份，克隆后再改写。
    static string _parsedHtmlSource = "";
    static IDocument? _parsedHtml;

    /// <summary>一次样张渲染的产物：块数、按文档顺序排列的段落角色，以及改为文字提示的配图。</summary>
    public readonly record struct RenderResult(int BlockCount, IReadOnlyList<string> ParagraphRoles, IReadOnlyList<ImageWarning> ImageWarnings)
    {
        /// <summary>整本导出并入的商务模版章节中出现的字段 ID。</summary>
        public IReadOnlyList<string> BusinessFieldIds { get; init; } = [];

        /// <summary>并入商务模版时去掉的、无法迁移的内容说明。</summary>
        public IReadOnlyList<string> BusinessWarnings { get; init; } = [];

        /// <summary>整本导出正文中“【待填写”标记的处数。</summary>
        public int PendingMarkCount { get; init; }

        /// <summary>整本导出生成的目录；目录生成小节不存在时为 null。</summary>
        public TocResult? Toc { get; init; }

        /// <summary>整本导出的页码引用与锚点；两者都没有时为 null。</summary>
        public PageRefResult? PageRefs { get; init; }
    }

    /// <summary>整本导出中目录的位置、标题、所在样式范围，以及分页加在哪个块上。</summary>
    sealed class TocState(Wp.SdtBlock sdt, Wp.Paragraph title, FormatReader rangeFormat)
    {
        public Wp.SdtBlock Sdt { get; } = sdt;
        public Wp.Paragraph Title { get; } = title;
        public FormatReader RangeFormat { get; } = rangeFormat;
        public Wp.Paragraph? StartBlock { get; set; }
    }

    /// <summary>整本导出中商务模版章节所在页面组的取值；external: 前缀为独立外部 Word 章节页面组；其余为 true / false 表示是否套用模板页面。</summary>
    const string BusinessPageTemplate = "business";
    const string ExternalPagePrefix = "external:";

    // 正文、商务占位和程序提示统一使用；不带说明的“【待填写】”同样计数。
    const string PendingMarkPrefix = "【待填写";

    /// <summary>导出 Word 中程序写入的待补充提示，与正文和商务占位统一为【待填写：说明】，用户搜索一个关键词即可逐项处理。</summary>
    public static string PendingMark(string note) => $"{PendingMarkPrefix}：{note}】";

    /// <summary>新建骨架、直接写入 HTML 正文，再统一应用模板格式。</summary>
    public static RenderResult Render(
        string assetRoot,
        string outputPath,
        string html,
        JsonElement exportFormat,
        ChromeAssets? chrome = null,
        bool wholeDocument = false,
        IReadOnlyDictionary<string, string>? assetTypes = null,
        BusinessTemplateSource? businessTemplate = null,
        IReadOnlyList<ExternalChapterSource>? externalChapters = null,
        ChromeAssets? altChrome = null)
    {
        chrome ??= ChromeAssets.Empty;
        var assets = new FigureAssets(assetTypes);
        if (wholeDocument) return RenderWholeDocument(assetRoot, outputPath, html, exportFormat, chrome, altChrome, assets, businessTemplate, externalChapters);
        var format = new FormatReader(exportFormat);
        var prepared = PrepareHtml(html, format);
        Directory.CreateDirectory(Path.GetDirectoryName(outputPath)!);
        if (File.Exists(outputPath)) File.Delete(outputPath);

        using var document = WordprocessingDocument.Create(outputPath, WordprocessingDocumentType.Document);
        CreateSkeleton(document, format, chrome);
        var mainPart = document.MainDocumentPart!;
        // 样张是临时派生文件；完整校验仍由正式正文插入路径负责。
        var blockCount = RestrictedHtmlWordInserter.InsertIntoContent(
            assetRoot,
            mainPart,
            mainPart.Document.Body!,
            format.Number(format.Section("image"), "max_width_percent", 90),
            prepared.Document,
            assets,
            cacheAssets: true);
        ApplyFormatting(document, format, prepared.Tables);
        return new RenderResult(blockCount, CollectParagraphRoles(document), assets.Warnings);
    }

    /// <summary>
    /// 在同一 Word 包内转换各样式范围，共享图片关系；仅在页面范围或纸张方向切换时分节。
    /// 商务模版章节统一纸张大小、页边距与页眉页脚，但保留各章在招标原件中的原始纸张方向。
    /// </summary>
    static RenderResult RenderWholeDocument(string assetRoot, string outputPath, string html, JsonElement exportFormat, ChromeAssets chrome, ChromeAssets? altChrome, FigureAssets assets, BusinessTemplateSource? businessTemplate, IReadOnlyList<ExternalChapterSource>? externalChapters = null)
    {
        var format = new FormatReader(exportFormat);
        // 纸张大小、双栏、页边距、页眉、页脚、页码和一级标题另起页全局生效；商务模版章与外部 Word 章保留各自原有纸张方向。
        var fullPage = format.Section("page");
        var defaultLandscape = format.Text(fullPage, "orientation", "portrait") == "landscape";
        var plainPage = new Dictionary<string, JsonElement>();
        foreach (var name in new[] { "paper_size", "orientation", "margin_top_cm", "margin_bottom_cm", "margin_left_cm", "margin_right_cm" })
        {
            if (fullPage.TryGetProperty(name, out var value)) plainPage[name] = value;
        }
        var level1PageBreak = format.Bool(format.Root, "heading_level1_page_break_before", false);
        var coverPageFormat = new FormatReader(JsonSerializer.SerializeToElement(new { page = plainPage }));
        var portraitFormat = defaultLandscape ? FormatWithOrientation(format, false) : format;
        var landscapeFormat = defaultLandscape ? format : FormatWithOrientation(format, true);
        var portraitCoverFormat = defaultLandscape ? FormatWithOrientation(coverPageFormat, false) : coverPageFormat;
        var landscapeCoverFormat = defaultLandscape ? coverPageFormat : FormatWithOrientation(coverPageFormat, true);
        var portraitChrome = defaultLandscape ? (altChrome ?? chrome) : chrome;
        var landscapeChrome = defaultLandscape ? chrome : (altChrome ?? chrome);
        var ranges = ParseHtml(html).Body!.Children.ToList();
        Directory.CreateDirectory(Path.GetDirectoryName(outputPath)!);
        using var document = WordprocessingDocument.Create(outputPath, WordprocessingDocumentType.Document);
        // 样式表按所选导出模板初始化，初始占位分节仅承载基础纸张边距，避免生成多余的孤立页眉页脚部件。
        CreateSkeleton(document, format, ChromeAssets.Empty, sectionFormat: coverPageFormat);
        var mainPart = document.MainDocumentPart!;
        var body = mainPart.Document!.Body!;
        using var merger = businessTemplate is null ? null : BusinessTemplateMerger.Open(businessTemplate, mainPart);
        var externalMergers = new Dictionary<string, BusinessTemplateMerger>(StringComparer.Ordinal);
        try
        {
        if (externalChapters is { Count: > 0 })
        {
            for (var extIdx = 0; extIdx < externalChapters.Count; extIdx++)
            {
                var ext = externalChapters[extIdx];
                if (!externalMergers.ContainsKey(ext.Id))
                {
                    externalMergers[ext.Id] = BusinessTemplateMerger.OpenExternal(ext, extIdx, mainPart);
                }
            }
        }
        var rangeOrientations = ResolveRangeOrientations(ranges, defaultLandscape, merger, externalMergers);
        var result = new List<OpenXmlElement>();
        var blockCount = 0;
        var index = 0;
        TocState? toc = null;
        var anchorId = PageReferenceBuilder.FirstBookmarkId;
        string NextAnchorId() => (anchorId++).ToString(CultureInfo.InvariantCulture);
        while (index < ranges.Count)
        {
            var pageKind = ranges[index].GetAttribute("data-yb-export-page-template") ?? "false";
            var coverPage = ranges[index].GetAttribute("data-yb-cover-page") == "true";
            var sectionLandscape = rangeOrientations[index];
            var businessPage = pageKind == BusinessPageTemplate;
            var externalPage = pageKind.StartsWith(ExternalPagePrefix, StringComparison.Ordinal);
            var externalId = externalPage ? pageKind[ExternalPagePrefix.Length..] : "";
            var activeFormat = sectionLandscape ? landscapeFormat : portraitFormat;
            var activeCoverFormat = sectionLandscape ? landscapeCoverFormat : portraitCoverFormat;
            // 封面分节不显示页眉、页脚与页码，仅统一纸张大小和页边距；其余分节全本统一页眉、页脚与连续页码，并按分节实际方向匹配装饰资产。
            var sectionFormat = coverPage ? activeCoverFormat : activeFormat;
            var sectionChrome = coverPage ? ChromeAssets.Empty : (sectionLandscape ? landscapeChrome : portraitChrome);
            var firstPageDifferent = !coverPage && result.Count == 0 && format.Bool(fullPage, "first_page_different", false);
            var section = CreateSectionProperties(mainPart, sectionFormat, sectionChrome, firstPageDifferent: firstPageDifferent);
            if (businessPage)
            {
                (merger ?? throw new InvalidOperationException("整本导出缺少商务模版")).ApplyBusinessLayoutSettings(section);
            }
            else if (externalPage)
            {
                if (!externalMergers.TryGetValue(externalId, out var extMerger))
                {
                    throw new InvalidOperationException($"整本导出缺少外部 Word 章节：{externalId}");
                }
                extMerger.ApplyPageSettings(section, sectionChrome.HasLayout);
            }
            AddEmptyChromeReferences(mainPart, section);
            WordStructure.RemoveChildren<Wp.PageNumberType>(section);
            if (result.Count == 0 && format.Bool(fullPage, "page_number_enabled", false))
                section.AddChild(new Wp.PageNumberType { Start = Math.Max(1, format.Integer(fullPage, "page_number_start", 1)) }, true);
            var pageElements = new List<OpenXmlElement>();
            var afterChapter = false;
            var afterGenerated = false;
            var pendingPageBreak = false;
            do
            {
                var range = ranges[index++];
                var externalChapterId = range.GetAttribute("data-yb-external-chapter");
                if (!string.IsNullOrEmpty(externalChapterId))
                {
                    if (!externalMergers.TryGetValue(externalChapterId, out var extMerger))
                    {
                        throw new InvalidOperationException($"整本导出缺少外部 Word 章节：{externalChapterId}");
                    }
                    var level = int.TryParse(range.GetAttribute("data-yb-business-level"), out var parsedLevel) ? parsedLevel : 1;
                    var front = range.GetAttribute("data-yb-front-page") == "true";
                    var unifyHeading = range.GetAttribute("data-yb-export-template") == "true";
                    var outlineNumber = range.GetAttribute("data-yb-outline-number");
                    var unifyNumber = !front && !string.IsNullOrWhiteSpace(outlineNumber);
                    var movedStartPageNumber = false;
                    Wp.SectionProperties BuildExternalInternalSection(Wp.SectionProperties sourceSect)
                    {
                        var internalLandscape = BusinessTemplateMerger.IsLandscape(sourceSect);
                        var internalChrome = coverPage ? ChromeAssets.Empty : (internalLandscape ? landscapeChrome : portraitChrome);
                        Wp.SectionProperties internalSect;
                        if (internalLandscape == sectionLandscape)
                        {
                            internalSect = (Wp.SectionProperties)section.CloneNode(true);
                        }
                        else
                        {
                            var internalFormat = coverPage
                                ? (internalLandscape ? landscapeCoverFormat : portraitCoverFormat)
                                : (internalLandscape ? landscapeFormat : portraitFormat);
                            internalSect = CreateSectionProperties(mainPart, internalFormat, internalChrome, firstPageDifferent: firstPageDifferent && !movedStartPageNumber);
                            AddEmptyChromeReferences(mainPart, internalSect);
                            WordStructure.RemoveChildren<Wp.PageNumberType>(internalSect);
                            if (!movedStartPageNumber && section.GetFirstChild<Wp.PageNumberType>() is { } startPageNum)
                            {
                                internalSect.AddChild(startPageNum.CloneNode(true), true);
                            }
                        }
                        if (!movedStartPageNumber)
                        {
                            movedStartPageNumber = true;
                            WordStructure.RemoveChildren<Wp.PageNumberType>(section);
                        }
                        else
                        {
                            WordStructure.RemoveChildren<Wp.PageNumberType>(internalSect);
                        }
                        BusinessTemplateMerger.ApplySectionPageSettings(internalSect, sourceSect, internalChrome.HasLayout, copySectionType: true);
                        return internalSect;
                    }
                    var extStartOnNewPage = afterChapter && (pendingPageBreak || afterGenerated || (level == 1 && level1PageBreak));
                    pageElements.AddRange(extMerger.ImportChapter(
                        externalChapterId,
                        range.GetAttribute("data-yb-business-title") ?? "",
                        level,
                        stripLeadingPageBreak: !afterChapter,
                        startOnNewPage: extStartOnNewPage,
                        out var extTrailingBreak,
                        new PageAnchorRequest(
                            SplitAnchorIds(range.GetAttribute("data-yb-anchor-start")),
                            SplitAnchorIds(range.GetAttribute("data-yb-anchor-end")),
                            NextAnchorId),
                        OutlineNumberText(outlineNumber, format, level),
                        !unifyHeading || front ? null : title => ApplyUnifiedHeading(title, activeFormat, level),
                        withTitle: !coverPage,
                        trimTrailingBlank: true,
                        removeHeadingNumbers: unifyNumber,
                        autoInsertTitleIfUnmatched: true,
                        buildInternalSection: BuildExternalInternalSection));
                    afterChapter = true;
                    afterGenerated = false;
                    pendingPageBreak = extTrailingBreak;
                    continue;
                }
                var chapterId = range.GetAttribute("data-yb-business-chapter");
                if (!string.IsNullOrEmpty(chapterId))
                {
                    // 商务生成模板（attach 附在叶子后、body 作为只有标题章节的正文）随所挂叶子的页面组，可以位于技术方案中间。
                    var generated = range.GetAttribute("data-yb-generated");
                    if (!businessPage && generated is null) throw new InvalidOperationException("商务模版章节必须位于 business 页面范围");
                    // 组首或父目录标题之后的章节去掉开头分页；同组内每份独立提取的商务表单（无论目录层级）均统一按段前分页独立起页。
                    // attach 另起一页，body 紧接所挂章节；所有导出章节统一去掉章末预留空段，避免填完内容后空行溢到下一页撑出空白页。
                    // 开启统一章节标题时（data-yb-export-template="true"）按所选导出模板统一标题样式与序号；封面等前置页和无标题正文始终保持模版原样。
                    var level = int.TryParse(range.GetAttribute("data-yb-business-level"), out var parsedLevel) ? parsedLevel : 1;
                    var front = range.GetAttribute("data-yb-front-page") == "true";
                    var unifyHeading = range.GetAttribute("data-yb-export-template") == "true";
                    var outlineNumber = range.GetAttribute("data-yb-outline-number");
                    var unifyNumber = !front && generated is null && !string.IsNullOrWhiteSpace(outlineNumber);
                    var startOnNewPage = generated switch
                    {
                        "attach" => pageElements.Count > 0,
                        "body" => false,
                        _ => afterChapter,
                    };
                    pageElements.AddRange(merger!.ImportChapter(
                        chapterId,
                        range.GetAttribute("data-yb-business-title") ?? "",
                        level,
                        stripLeadingPageBreak: generated is null && !afterChapter,
                        startOnNewPage: startOnNewPage,
                        out var chapterTrailingBreak,
                        new PageAnchorRequest(
                            SplitAnchorIds(range.GetAttribute("data-yb-anchor-start")),
                            SplitAnchorIds(range.GetAttribute("data-yb-anchor-end")),
                            NextAnchorId),
                        OutlineNumberText(outlineNumber, format, level),
                        !unifyHeading || front || generated == "body" ? null : title => ApplyUnifiedHeading(title, activeFormat, level),
                        withTitle: generated != "body" && !coverPage,
                        trimTrailingBlank: true,
                        removeHeadingNumbers: unifyNumber));
                    afterChapter = true;
                    afterGenerated = generated is not null;
                    pendingPageBreak = generated == "body" ? (pendingPageBreak || chapterTrailingBreak) : chapterTrailingBreak;
                    continue;
                }
                var applyPendingBreak = pendingPageBreak && pageElements.Count > 0;
                afterChapter = false;
                afterGenerated = false;
                pendingPageBreak = false;
                var rangeFormat = activeFormat;
                WordStructure.ClearContent(body);
                body.AppendChild(section.CloneNode(true));
                var prepared = PrepareHtml(range.InnerHtml, rangeFormat, outlineOnly: true);
                blockCount += RestrictedHtmlWordInserter.InsertIntoContent(assetRoot, mainPart, body,
                    rangeFormat.Number(rangeFormat.Section("image"), "max_width_percent", 90), prepared.Document, assets, cacheAssets: true);
                ApplyLayoutBookmarks(body, result.Concat(pageElements).SelectMany(item => item.Descendants<Wp.BookmarkStart>()).Count());
                PageReferenceBuilder.ApplyAnchors(body, NextAnchorId);
                // 目录先换成内容控件再格式化，页框遇到非段落块会收口，不会把目录卷进正文框表格。
                if (TableOfContentsBuilder.ReplaceMarker(body) is { } tocSdt)
                {
                    if (toc is not null) throw new InvalidOperationException("整本导出只能生成一个目录");
                    toc = new TocState(tocSdt, tocSdt.PreviousSibling() as Wp.Paragraph ?? throw new InvalidOperationException("目录缺少标题"), rangeFormat);
                }
                ApplyFormatting(document, rangeFormat, prepared.Tables, rangeOnly: true);
                if (applyPendingBreak)
                {
                    BusinessTemplateMerger.StartOnNewPage(body);
                }
                foreach (var element in body.ChildElements.Where(item => item is not Wp.SectionProperties).ToList())
                {
                    pageElements.Add(WordStructure.Detach(element));
                }
            }
            while (index < ranges.Count
                && (ranges[index].GetAttribute("data-yb-export-page-template") ?? "false") == pageKind
                && (ranges[index].GetAttribute("data-yb-cover-page") == "true") == coverPage
                && rangeOrientations[index] == sectionLandscape);

            WordStructure.ClearContent(body);
            body.Append(pageElements);
            body.AppendChild(section);
            if (!coverPage && !businessPage && !externalPage && !ChapterFrameEnabled(activeFormat)) ApplyTwoColumnHeadingSections(mainPart, body, activeFormat);
            RemoveLeadingPageBreak(body);
            if (toc is { StartBlock: null } && ReferenceEquals(toc.Sdt.Parent, body)) PlaceTableOfContents(toc);
            // 同一页面范围内的父标题和正文连续；仅在模板页面切换时另起一页。
            if (index < ranges.Count)
            {
                WordStructure.Detach(section);
                WordStructure.SetSingleChild(section, new Wp.SectionType { Val = Wp.SectionMarkValues.NextPage });
                body.AppendChild(new Wp.Paragraph(new Wp.ParagraphProperties(section)));
            }
            foreach (var element in body.ChildElements.ToList())
            {
                result.Add(WordStructure.Detach(element));
            }
        }
        body.Append(result);
        var pageRefs = PageReferenceBuilder.ReplaceReferences(body, toc?.Sdt);
        var tocResult = toc is null ? null : BuildTableOfContents(mainPart, body, toc);
        // 分范围转换时图片编号从各范围起算；合成后统一文档及页眉页脚的绘图编号。
        uint drawingId = 1;
        var roots = new OpenXmlElement[] { mainPart.Document }
            .Concat(mainPart.HeaderParts.Select(part => (OpenXmlElement)part.Header))
            .Concat(mainPart.FooterParts.Select(part => (OpenXmlElement)part.Footer));
        foreach (var root in roots)
        {
            foreach (var drawing in root.Descendants<DW.DocProperties>()) drawing.Id = drawingId++;
        }
        mainPart.Document.Save();
        foreach (var part in mainPart.HeaderParts) part.Header.Save();
        foreach (var part in mainPart.FooterParts) part.Footer.Save();
        var allBusinessWarnings = (merger?.Warnings ?? []).Concat(externalMergers.Values.SelectMany(item => item.Warnings)).ToList();
        return new RenderResult(blockCount, CollectParagraphRoles(document), assets.Warnings)
        {
            BusinessFieldIds = merger?.FieldIds ?? [],
            BusinessWarnings = allBusinessWarnings,
            PendingMarkCount = CountPendingMarks(body),
            Toc = tocResult,
            PageRefs = pageRefs.Count > 0 || pageRefs.Anchors.Count > 0 ? pageRefs : null,
        };
        }
        finally
        {
            foreach (var extMerger in externalMergers.Values) extMerger.Dispose();
        }
    }

    /// <summary>派生一份仅切换 page.orientation 的格式配置，供横纵混排分节复用尺寸、栏宽与装饰计算。</summary>
    static FormatReader FormatWithOrientation(FormatReader source, bool landscape)
    {
        var root = source.Root.ValueKind == JsonValueKind.Object
            ? source.Root.EnumerateObject().ToDictionary(item => item.Name, item => item.Value)
            : new Dictionary<string, JsonElement>();
        var page = root.TryGetValue("page", out var rawPage) && rawPage.ValueKind == JsonValueKind.Object
            ? rawPage.EnumerateObject().ToDictionary(item => item.Name, item => item.Value)
            : new Dictionary<string, JsonElement>();
        page["orientation"] = JsonSerializer.SerializeToElement(landscape ? "landscape" : "portrait");
        root["page"] = JsonSerializer.SerializeToElement(page);
        return new FormatReader(JsonSerializer.SerializeToElement(root));
    }

    /// <summary>推导每个导出片段的实际纸张方向：商务章保留各自原始方向，外部章节取源文档末节方向，其余沿用导出模板方向。</summary>
    static bool[] ResolveRangeOrientations(
        IReadOnlyList<IElement> ranges,
        bool defaultLandscape,
        BusinessTemplateMerger? merger,
        IReadOnlyDictionary<string, BusinessTemplateMerger> externalMergers)
    {
        var orientations = new bool?[ranges.Count];
        for (var i = 0; i < ranges.Count; i += 1)
        {
            var range = ranges[i];
            var pageKind = range.GetAttribute("data-yb-export-page-template") ?? "false";
            if (pageKind == BusinessPageTemplate)
            {
                var chapterId = range.GetAttribute("data-yb-business-chapter");
                if (!string.IsNullOrEmpty(chapterId))
                {
                    var generated = range.GetAttribute("data-yb-generated");
                    if (generated is not null)
                    {
                        var prevSameGroup = i > 0
                            && (ranges[i - 1].GetAttribute("data-yb-export-page-template") ?? "false") == BusinessPageTemplate
                            && (ranges[i - 1].GetAttribute("data-yb-cover-page") == "true") == (range.GetAttribute("data-yb-cover-page") == "true")
                            && orientations[i - 1].HasValue;
                        orientations[i] = prevSameGroup
                            ? orientations[i - 1]!.Value
                            : (merger?.IsDocumentLandscape() ?? defaultLandscape);
                    }
                    else
                    {
                        orientations[i] = (merger ?? throw new InvalidOperationException("整本导出缺少商务模版")).IsChapterLandscape(chapterId);
                    }
                }
                continue;
            }
            if (pageKind.StartsWith(ExternalPagePrefix, StringComparison.Ordinal))
            {
                var externalId = pageKind[ExternalPagePrefix.Length..];
                orientations[i] = externalMergers.TryGetValue(externalId, out var extMerger)
                    ? extMerger.IsDocumentLandscape()
                    : defaultLandscape;
                continue;
            }
            orientations[i] = defaultLandscape;
        }

        // 商务页面组里的 HTML 父目录标题继承其后首个同组商务章的方向，避免与子章拆节产生孤立标题页。
        for (var i = ranges.Count - 1; i >= 0; i -= 1)
        {
            if (orientations[i].HasValue) continue;
            var nextSameGroup = i + 1 < ranges.Count
                && (ranges[i + 1].GetAttribute("data-yb-export-page-template") ?? "false") == BusinessPageTemplate
                && (ranges[i + 1].GetAttribute("data-yb-cover-page") == "true") == (ranges[i].GetAttribute("data-yb-cover-page") == "true")
                && orientations[i + 1].HasValue;
            orientations[i] = nextSameGroup
                ? orientations[i + 1]!.Value
                : (merger?.IsDocumentLandscape() ?? defaultLandscape);
        }

        return orientations.Select(item => item ?? defaultLandscape).ToArray();
    }

    /// <summary>
    /// 目录单独成页：分页加在目录标题前，标题前紧挨着没有正文的父标题时加在这串父标题之前；目录之后的下一块另起一页。
    /// 已是页面组首块时不再分页。页框模式下目录不进框，给标题补底边封口。
    /// 目录后紧接硬分页，是 Main 复测目录页数后统一平移后续页码的前提。
    /// </summary>
    static void PlaceTableOfContents(TocState toc)
    {
        var level = HeadingLevelOf(toc.Title);
        Wp.Paragraph start = toc.Title;
        while (start.PreviousSibling() is Wp.Paragraph previous && HeadingLevelOf(previous) is > 0 and var parentLevel && parentLevel < level)
        {
            start = previous;
            level = parentLevel;
        }
        if (!ReferenceEquals(start, toc.Title) && toc.Title.ParagraphProperties is { } titleProperties) WordStructure.RemoveChildren<Wp.PageBreakBefore>(titleProperties);
        if (start.PreviousSibling() is not null) EnsureParagraphProperties(start).PageBreakBefore = new Wp.PageBreakBefore();
        toc.StartBlock = start;

        var next = toc.Sdt.NextSibling();
        // 双栏时一级标题前插入的连续分节空段不承载内容，分页加在其后的标题上。
        while (next is Wp.Paragraph { ParagraphProperties.SectionProperties: not null } breakParagraph
            && string.IsNullOrWhiteSpace(breakParagraph.InnerText)
            && breakParagraph.ParagraphProperties.SectionProperties.GetFirstChild<Wp.SectionType>()?.Val?.Value == Wp.SectionMarkValues.Continuous)
        {
            next = next.NextSibling();
        }
        if (next is Wp.Paragraph paragraph) EnsureParagraphProperties(paragraph).PageBreakBefore = new Wp.PageBreakBefore();
        else if (next is Wp.Table table)
        {
            table.InsertBeforeSelf(new Wp.Paragraph(new Wp.ParagraphProperties(
                new Wp.PageBreakBefore(),
                new Wp.SpacingBetweenLines { Before = "0", After = "0", Line = "20", LineRule = Wp.LineSpacingRuleValues.Exact })));
        }

        var border = toc.RangeFormat.Section("heading_border");
        if (ChapterFrameEnabled(toc.RangeFormat)
            && toc.RangeFormat.Bool(border, "include_headings", true)
            && !toc.RangeFormat.Bool(border, "heading_bottom_border_enabled", false))
        {
            WordStructure.SetSingleChild(EnsureParagraphProperties(toc.Title), CreateChapterFrameBorders(
                Color(toc.RangeFormat.Text(border, "border_color", "#cfd8ee"), "CFD8EE"),
                topLine: true,
                bottomLine: true,
                topLineSpacePt: (uint)Math.Max(0, Math.Round(toc.RangeFormat.Number(border, "heading_top_border_space_pt", ChapterFrameLineSpacePt))),
                bottomLineSpacePt: (uint)Math.Max(0, Math.Round(toc.RangeFormat.Number(border, "heading_bottom_border_space_pt", ChapterFrameLineSpacePt)))));
        }
    }

    /// <summary>目录条目跟随目录所在样式范围的正文字体、字号和行距，段前段后为 0，每级缩进 2 字符。</summary>
    static TocResult BuildTableOfContents(MainDocumentPart mainPart, Wp.Body body, TocState toc)
    {
        var format = toc.RangeFormat;
        var text = format.Section("body_text");
        var halfPoints = FontHalfPoints(format.Text(text, "size", "小四"));
        var spacing = CreateBodySpacing(format);
        spacing.BeforeLines = null;
        spacing.AfterLines = null;
        spacing.Before = "0";
        spacing.After = "0";
        return TableOfContentsBuilder.Build(
            mainPart,
            body,
            toc.Sdt,
            toc.Title,
            HeadingLevelOf(toc.Title),
            toc.StartBlock ?? toc.Title,
            new TocStyleSpec(format.Text(text, "font", "宋体"), halfPoints, spacing, CharsToTwips(2, halfPoints)));
    }

    /// <summary>按段落拼接文字统计标记，标记跨 run 也能计入；文本框兼容显示与主显示重复，不计入；目录条目抄录标题，不重复计入。</summary>
    static int CountPendingMarks(Wp.Body body) => body.Descendants<Wp.Text>()
        .Where(text => !text.Ancestors<AlternateContentFallback>().Any())
        .Where(text => !text.Ancestors<Wp.SdtBlock>().Any(TableOfContentsBuilder.IsToc))
        .GroupBy(text => text.Ancestors<Wp.Paragraph>().FirstOrDefault())
        .Sum(group =>
        {
            var text = string.Concat(group.Select(item => item.Text));
            var count = 0;
            for (var index = text.IndexOf(PendingMarkPrefix, StringComparison.Ordinal); index >= 0; index = text.IndexOf(PendingMarkPrefix, index + PendingMarkPrefix.Length, StringComparison.Ordinal)) count++;
            return count;
        });

    /// <summary>自检副本的定位段落转为零宽书签，不进入可见正文或改变分页。</summary>
    /// <summary>商务章节上的锚点属性：空格分隔的目录节点 ID。</summary>
    static IReadOnlyList<string> SplitAnchorIds(string? value) =>
        (value ?? "").Split(' ', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);

    static void ApplyLayoutBookmarks(Wp.Body body, int bookmarkId)
    {
        const string prefix = "YIBIAOLAYOUT:yb_layout_";
        foreach (var marker in body.Elements<Wp.Paragraph>().Where(p => p.InnerText.StartsWith(prefix, StringComparison.Ordinal)).ToList())
        {
            var next = marker.NextSibling();
            var target = next as Wp.Paragraph ?? next?.Descendants<Wp.Paragraph>().FirstOrDefault();
            if (target is null) throw new InvalidOperationException("格式自检书签缺少对应正文块");
            var id = (bookmarkId++).ToString(CultureInfo.InvariantCulture);
            var start = new Wp.BookmarkStart { Id = id, Name = marker.InnerText["YIBIAOLAYOUT:".Length..] };
            if (target.ParagraphProperties is { } properties) target.InsertAfter(start, properties);
            else target.PrependChild(start);
            target.InsertAfter(new Wp.BookmarkEnd { Id = id }, start);
            WordStructure.Remove(marker);
        }
    }

    /// <summary>无装饰范围明确引用空页眉页脚，避免 Word 自动沿用上一节。</summary>
    static void AddEmptyChromeReferences(MainDocumentPart mainPart, Wp.SectionProperties section)
    {
        if (!section.Elements<Wp.HeaderReference>().Any())
        {
            var part = mainPart.AddNewPart<HeaderPart>();
            part.Header = new Wp.Header(new Wp.Paragraph());
            part.Header.Save();
            section.PrependChild(new Wp.HeaderReference { Id = mainPart.GetIdOfPart(part), Type = Wp.HeaderFooterValues.Default });
        }
        if (!section.Elements<Wp.FooterReference>().Any())
        {
            var part = mainPart.AddNewPart<FooterPart>();
            part.Footer = new Wp.Footer(new Wp.Paragraph());
            part.Footer.Save();
            section.InsertBefore(new Wp.FooterReference { Id = mainPart.GetIdOfPart(part), Type = Wp.HeaderFooterValues.Default },
                section.ChildElements.FirstOrDefault(item => item is not Wp.HeaderReference));
        }
    }

    /// <summary>为当前范围复制列表编号定义，模板调整不会污染其他范围共用的编号。</summary>
    static HashSet<int> IsolateNumbering(MainDocumentPart mainPart, Wp.Body body)
    {
        var numbering = mainPart.NumberingDefinitionsPart?.Numbering;
        var abstractIds = new HashSet<int>();
        if (numbering is null) return abstractIds;
        var nextAbstract = numbering.Elements<Wp.AbstractNum>().Select(item => item.AbstractNumberId!.Value).DefaultIfEmpty(-1).Max() + 1;
        var nextNumber = numbering.Elements<Wp.NumberingInstance>().Select(item => item.NumberID!.Value).DefaultIfEmpty(0).Max() + 1;
        foreach (var group in body.Descendants<Wp.NumberingId>().GroupBy(item => item.Val!.Value).ToList())
        {
            var instance = numbering.Elements<Wp.NumberingInstance>().First(item => item.NumberID!.Value == group.Key);
            var source = numbering.Elements<Wp.AbstractNum>().First(item => item.AbstractNumberId!.Value == instance.AbstractNumId!.Val!.Value);
            var clone = (Wp.AbstractNum)source.CloneNode(true);
            clone.AbstractNumberId = nextAbstract++;
            // HtmlToOpenXml 用名称索引内置列表；副本不能继续占用 disc/decimal 名称。
            clone.AbstractNumDefinitionName = new Wp.AbstractNumDefinitionName { Val = $"yibiao-range-{clone.AbstractNumberId}" };
            numbering.InsertBefore(clone, numbering.Elements<Wp.NumberingInstance>().First());
            var number = (Wp.NumberingInstance)instance.CloneNode(true);
            number.NumberID = nextNumber++;
            number.AbstractNumId!.Val = clone.AbstractNumberId;
            numbering.AppendChild(number);
            abstractIds.Add(clone.AbstractNumberId!.Value);
            foreach (var reference in group) reference.Val = number.NumberID;
        }
        return abstractIds;
    }

    /// <summary>
    /// 按文档顺序列出正文里每个段落的角色。
    /// 预览侧的编辑器按同样的顺序枚举段落，两边用下标对齐，
    /// 所以这里必须包含表格单元格内的段落，且顺序不能与最终 XML 有出入。
    /// </summary>
    static IReadOnlyList<string> CollectParagraphRoles(WordprocessingDocument document)
    {
        var content = document.MainDocumentPart?.Document.Body;
        if (content is null) return [];

        var roles = new List<string>();
        foreach (var paragraph in content.Descendants<Wp.Paragraph>())
        {
            var styleId = paragraph.ParagraphProperties?.ParagraphStyleId?.Val?.Value ?? "";
            roles.Add(styleId.StartsWith("Heading", StringComparison.Ordinal)
                ? styleId.ToLowerInvariant()
                : "other");
        }
        return roles;
    }

    /// <summary>解析样张 HTML；同一份源码复用上次的解析结果，每次交出独立副本。</summary>
    static IDocument ParseHtml(string html)
    {
        if (_parsedHtml is null || !string.Equals(_parsedHtmlSource, html, StringComparison.Ordinal))
        {
            _parsedHtml = new HtmlParser().ParseDocument(html);
            _parsedHtmlSource = html;
        }

        return (IDocument)_parsedHtml.Clone(true);
    }

    /// <summary>给标题、列表和图表标题加入临时标记，供 Word 后处理精确识别；顶层普通段落中的 &lt;br&gt; 先拆分为独立段落。</summary>
    static PreparedHtml PrepareHtml(string html, FormatReader format, bool outlineOnly = false)
    {
        var document = ParseHtml(html);
        SplitTopLevelParagraphBreaks(document);
        var counters = new int[6];
        foreach (var heading in document.QuerySelectorAll("h1,h2,h3,h4,h5,h6"))
        {
            var level = int.Parse(heading.LocalName[1..], CultureInfo.InvariantCulture);
            counters[level - 1] += 1;
            Array.Clear(counters, level, counters.Length - level);
            var outlineNumber = heading.GetAttribute("data-yb-outline-number");
            var number = outlineOnly
                ? (outlineNumber is null ? "" : FormatHeadingNumber(outlineNumber.Split('.').Select(int.Parse).ToArray(), format.Heading(level)))
                : FormatHeadingNumber(counters[..level], format.Heading(level));
            if (outlineOnly && outlineNumber is not null && format.Heading(level).ValueKind == JsonValueKind.Undefined) number = outlineNumber;
            var separator = number.Length > 0 && NeedsSpace(number) ? " " : "";
            heading.InsertBefore(
                document.CreateTextNode($"{HeadingMarker}{level}:{number}{separator}"),
                heading.FirstChild);
        }

        foreach (var item in document.QuerySelectorAll("li"))
        {
            var marker = item.ParentElement?.LocalName == "ol" ? OrderedListMarker : UnorderedListMarker;
            item.InsertBefore(document.CreateTextNode(marker), item.FirstChild);
        }

        var tables = document.QuerySelectorAll("table").Select(ReadTableSpec).ToList();
        foreach (var table in document.QuerySelectorAll("table").ToList())
        {
            var caption = table.Children.FirstOrDefault(item => item.LocalName == "caption");
            if (caption is null) continue;
            var paragraph = document.CreateElement("p");
            paragraph.TextContent = $"{TableCaptionMarker}{caption.TextContent.Trim()}";
            table.ParentElement?.InsertBefore(paragraph, table);
            caption.Remove();
        }

        foreach (var caption in document.QuerySelectorAll("figcaption"))
        {
            caption.TextContent = $"{FigureCaptionMarker}{caption.TextContent.Trim()}";
        }

        return new PreparedHtml(document, tables);
    }

    /// <summary>判断元素是否位于表格单元格、列表项或配图内部（此类容器内的 &lt;br&gt; 保持原样）。</summary>
    static bool IsInsideCompoundContainer(IElement element)
    {
        for (var parent = element.ParentElement; parent is not null; parent = parent.ParentElement)
        {
            if (parent.LocalName is "td" or "th" or "li" or "figure") return true;
        }
        return false;
    }

    /// <summary>
    /// 将正文顶层普通段落中的 &lt;br&gt; 拆分为多个独立 &lt;p&gt; 段落，
    /// 避免两端对齐拉伸软回车短行及同段仅首行缩进导致的左边缘错位。
    /// </summary>
    static void SplitTopLevelParagraphBreaks(IDocument document)
    {
        var targets = document.QuerySelectorAll("p")
            .Where(paragraph => paragraph.QuerySelector("br") is not null && !IsInsideCompoundContainer(paragraph))
            .ToList();
        foreach (var paragraph in targets)
        {
            var parent = paragraph.ParentElement;
            if (parent is null) continue;
            var lines = SplitInlineNodesByBreak(paragraph)
                .Where(nodes => nodes.Any(node => !string.IsNullOrWhiteSpace(node.TextContent)))
                .ToList();
            if (lines.Count == 0) continue;
            var originalId = paragraph.Id;
            for (var lineIndex = 0; lineIndex < lines.Count; lineIndex += 1)
            {
                var nextParagraph = document.CreateElement("p");
                if (lineIndex == 0 && !string.IsNullOrEmpty(originalId))
                {
                    nextParagraph.Id = originalId;
                }
                foreach (var node in lines[lineIndex])
                {
                    nextParagraph.AppendChild(node);
                }
                parent.InsertBefore(nextParagraph, paragraph);
            }
            paragraph.Remove();
        }
    }

    /// <summary>按 &lt;br&gt; 递归切分行内 DOM 子树，保持跨行行内格式标签闭合。</summary>
    static List<List<INode>> SplitInlineNodesByBreak(INode container)
    {
        var lines = new List<List<INode>> { new() };
        foreach (var child in container.ChildNodes)
        {
            if (child is IElement { LocalName: "br" })
            {
                lines.Add(new List<INode>());
                continue;
            }
            if (child is IElement element && element.QuerySelector("br") is not null)
            {
                var subLines = SplitInlineNodesByBreak(element);
                for (var index = 0; index < subLines.Count; index += 1)
                {
                    if (index > 0) lines.Add(new List<INode>());
                    if (subLines[index].Count > 0)
                    {
                        var wrapper = (IElement)element.Clone(false);
                        foreach (var subNode in subLines[index]) wrapper.AppendChild(subNode);
                        lines[^1].Add(wrapper);
                    }
                }
                continue;
            }
            lines[^1].Add(child.Clone(true));
        }
        return lines;
    }

    /// <summary>记录每张源表格的行列角色，转换后据此设置单元格样式。</summary>
    static TableSpec ReadTableSpec(IElement table)
    {
        var rows = new List<(IElement Row, bool IsHeaderRow)>();
        foreach (var child in table.Children)
        {
            if (child.LocalName == "tr") rows.Add((child, false));
            else if (child.LocalName is "thead" or "tbody" or "tfoot")
            {
                rows.AddRange(child.Children
                    .Where(item => item.LocalName == "tr")
                    .Select(item => (item, child.LocalName == "thead")));
            }
        }

        return new TableSpec(rows.Select(source =>
            new TableRowSpec(source.IsHeaderRow, source.Row.Children
                .Where(item => item.LocalName is "th" or "td")
                .Select(cell => ResolveCellRole(cell, source.IsHeaderRow))
                .ToList())).ToList());
    }

    static CellRole ResolveCellRole(IElement cell, bool isHeaderRow)
    {
        var scope = cell.GetAttribute("scope") ?? "";
        if (isHeaderRow || scope == "col") return CellRole.Header;
        if (scope == "row") return CellRole.FirstColumn;
        return CellRole.Body;
    }

    /// <summary>创建包含页面、样式、页眉页脚的空白文档；sectionFormat 可指定独立占位分节格式以避免产生孤立页眉页脚部件。</summary>
    static void CreateSkeleton(WordprocessingDocument document, FormatReader format, ChromeAssets chrome, FormatReader? sectionFormat = null)
    {
        var mainPart = document.AddMainDocumentPart();
        AddStyles(mainPart, format);
        AddDocumentSettings(mainPart);

        var section = CreateSectionProperties(mainPart, sectionFormat ?? format, chrome);
        mainPart.Document = new Wp.Document(new Wp.Body(section));
        mainPart.Document.Save();
    }

    /// <summary>写入默认正文与六级标题样式，HTML 转换器可直接复用。</summary>
    static void AddStyles(MainDocumentPart mainPart, FormatReader format)
    {
        var stylesPart = mainPart.AddNewPart<StyleDefinitionsPart>();
        var body = format.Section("body_text");
        var styles = new Wp.Styles(
            new Wp.Style(
                new Wp.StyleName { Val = "Normal" },
                // 正文逐段应用间距；Normal 不携带行单位，避免标题、图注和表格继承正文段间距。
                new Wp.StyleParagraphProperties(CreateSpacing(0, 0, 1)),
                CreateStyleRunProperties(
                    format.Text(body, "font", "宋体"),
                    FontHalfPoints(format.Text(body, "size", "小四")),
                    null,
                    null))
            {
                Type = Wp.StyleValues.Paragraph,
                StyleId = "Normal",
                Default = true,
            });

        for (var level = 1; level <= 6; level += 1)
        {
            var heading = format.Heading(level);
            styles.AppendChild(new Wp.Style(
                new Wp.StyleName { Val = $"Heading {level}" },
                new Wp.BasedOn { Val = "Normal" },
                new Wp.NextParagraphStyle { Val = "Normal" },
                new Wp.StyleParagraphProperties(
                    new Wp.KeepNext(),
                    CreateSpacing(
                        format.Number(heading, "spacing_before_pt", level <= 3 ? 10 : 5),
                        format.Number(heading, "spacing_after_pt", level <= 3 ? 10 : 5),
                        format.Number(heading, "line_spacing", 1)),
                    new Wp.OutlineLevel { Val = level - 1 }),
                CreateStyleRunProperties(
                    format.Text(heading, "font", level <= 5 ? "黑体" : "宋体"),
                    FontHalfPoints(format.Text(heading, "size", level == 1 ? "小二" : level == 2 ? "四号" : "小四")),
                    format.Bool(heading, "bold", false),
                    Color(format.Text(heading, "text_color", "#243048"), "243048")))
            {
                Type = Wp.StyleValues.Paragraph,
                StyleId = $"Heading{level}",
            });
        }

        stylesPart.Styles = styles;
        stylesPart.Styles.Save();
    }

    /// <summary>
    /// 声明 Word 2013 及以上的兼容模式 15 与软回车不拉伸（doNotExpandShiftReturn）。
    /// 不写兼容模式时 Word 按 2007 规则排版：百分比宽度的表格会把单元格左右边距加在栏宽之外，
    /// 满宽表格和章节页框只能写死绝对宽度，用户在 Word 里改页边距后就与标题段落边框错开。
    /// 开启软回车不拉伸后，两端对齐的表格单元格或列表项内使用 &lt;br&gt; 换行时短行不会被强制拉满整宽。
    /// 不写打开时更新域：Word 打开时的更新在排版完成前执行，目录页码会被算成 1，导出提示用户打开后手动更新。
    /// </summary>
    static void AddDocumentSettings(MainDocumentPart mainPart)
    {
        var settingsPart = mainPart.AddNewPart<DocumentSettingsPart>();
        var compatibility = new Wp.Compatibility();
        compatibility.AddChild(new Wp.DoNotExpandShiftReturn(), throwOnError: true);
        compatibility.AddChild(new Wp.CompatibilitySetting
        {
            Name = Wp.CompatSettingNameValues.CompatibilityMode,
            Uri = "http://schemas.microsoft.com/office/word",
            Val = "15",
        }, throwOnError: true);
        settingsPart.Settings = new Wp.Settings(compatibility);
        settingsPart.Settings.Save();
    }

    /// <summary>按模板构造页面尺寸、边距、分栏及页眉页脚引用。</summary>
    static Wp.SectionProperties CreateSectionProperties(
        MainDocumentPart mainPart,
        FormatReader format,
        ChromeAssets chrome,
        bool? firstPageDifferent = null)
    {
        var page = format.Section("page");
        var useDifferentFirstPage = firstPageDifferent ?? format.Bool(page, "first_page_different", false);
        var paper = PaperSizes.TryGetValue(format.Text(page, "paper_size", "a4"), out var found)
            ? found
            : PaperSizes["a4"];
        var landscape = format.Text(page, "orientation", "portrait") == "landscape";
        var width = MmToTwips(landscape ? paper.Height : paper.Width);
        var height = MmToTwips(landscape ? paper.Width : paper.Height);
        var section = new Wp.SectionProperties();

        AddHeaderReferences(mainPart, section, format, chrome, useDifferentFirstPage);
        AddFooterReferences(mainPart, section, format, chrome, useDifferentFirstPage);
        section.Append(
            new Wp.PageSize
            {
                Width = (uint)width,
                Height = (uint)height,
                Orient = landscape ? Wp.PageOrientationValues.Landscape : Wp.PageOrientationValues.Portrait,
            },
            new Wp.PageMargin
            {
                // 有装饰时用共享模块算好的边距（已让开装饰带），否则用配置值。
                Top = CmToTwips(chrome.HasLayout
                    ? chrome.MarginTopCm
                    : format.Number(page, "margin_top_cm", 2)),
                Bottom = CmToTwips(chrome.HasLayout
                    ? chrome.MarginBottomCm
                    : format.Number(page, "margin_bottom_cm", 2)),
                Left = (uint)CmToTwips(format.Number(page, "margin_left_cm", 2)),
                Right = (uint)CmToTwips(format.Number(page, "margin_right_cm", 2)),
                // 页眉：有装饰时贴顶（文字由浮动文本框定位），plain 走普通段落流用 1.25cm。
                // 页脚文字与浮动装饰使用共享布局中的距底边距离。
                Header = (uint)CmToTwips(chrome.HasLayout ? chrome.HeaderDistanceCm : 1.25),
                Footer = (uint)CmToTwips(chrome.FooterDistanceCm),
                Gutter = 0U,
            });
        if (format.Bool(page, "page_number_enabled", false))
        {
            section.AppendChild(new Wp.PageNumberType
            {
                Start = Math.Max(1, format.Integer(page, "page_number_start", 1)),
            });
        }
        if (landscape && format.Bool(page, "two_column", false))
        {
            section.AppendChild(new Wp.Columns { ColumnCount = 2, Space = "720" });
        }
        if (useDifferentFirstPage) section.AppendChild(new Wp.TitlePage());
        return section;
    }

    /// <summary>创建默认页眉；首页不同开启时另设空白首页页眉。</summary>
    static void AddHeaderReferences(
        MainDocumentPart mainPart,
        Wp.SectionProperties section,
        FormatReader format,
        ChromeAssets chrome,
        bool firstPageDifferent)
    {
        var page = format.Section("page");
        if (!format.Bool(page, "header_enabled", false)) return;

        var headerPart = mainPart.AddNewPart<HeaderPart>();
        headerPart.Header = new Wp.Header(CreateHeaderContent(format, chrome, headerPart));
        headerPart.Header.Save();
        section.AppendChild(new Wp.HeaderReference
        {
            Type = Wp.HeaderFooterValues.Default,
            Id = mainPart.GetIdOfPart(headerPart),
        });

        if (!firstPageDifferent) return;
        var firstPart = mainPart.AddNewPart<HeaderPart>();
        firstPart.Header = new Wp.Header(new Wp.Paragraph());
        firstPart.Header.Save();
        section.AppendChild(new Wp.HeaderReference
        {
            Type = Wp.HeaderFooterValues.First,
            Id = mainPart.GetIdOfPart(firstPart),
        });
    }

    /// <summary>创建默认页脚；装饰样式分别承载页码和正文区域。</summary>
    static void AddFooterReferences(
        MainDocumentPart mainPart,
        Wp.SectionProperties section,
        FormatReader format,
        ChromeAssets chrome,
        bool firstPageDifferent)
    {
        var page = format.Section("page");
        if (!format.Bool(page, "footer_enabled", false)
            && !format.Bool(page, "page_number_enabled", false)) return;

        var footerPart = mainPart.AddNewPart<FooterPart>();
        footerPart.Footer = new Wp.Footer(CreateFooterContent(format, chrome, footerPart));
        footerPart.Footer.Save();
        section.AppendChild(new Wp.FooterReference
        {
            Type = Wp.HeaderFooterValues.Default,
            Id = mainPart.GetIdOfPart(footerPart),
        });

        if (!firstPageDifferent) return;
        var firstPart = mainPart.AddNewPart<FooterPart>();
        firstPart.Footer = new Wp.Footer(new Wp.Paragraph());
        firstPart.Footer.Save();
        section.AppendChild(new Wp.FooterReference
        {
            Type = Wp.HeaderFooterValues.First,
            Id = mainPart.GetIdOfPart(firstPart),
        });
    }

    /// <summary>
    /// 页眉/页脚里的满页宽装饰图。
    ///
    /// 相对纸张定位、置于文字之下、不参与环绕 —— 这是 Word 做水印和信纸底图的标准做法，
    /// 装饰因此可以出血到页边之外，不受正文栏宽约束，也不占文档流高度。
    /// 段落底纹只能画矩形，渐变和斜切必须走图片。
    /// </summary>
    static Wp.Run CreateAnchoredPicture(
        OpenXmlPartContainer container,
        string imagePath,
        uint drawingId,
        string name,
        double widthCm,
        double heightCm,
        double xCm,
        double yCm,
        uint zIndex)
    {
        // 页眉和页脚各自持有 ImagePart，关系 ID 不能跨部件复用。
        var imagePart = container switch
        {
            HeaderPart header => header.AddImagePart(ImagePartType.Png),
            FooterPart footer => footer.AddImagePart(ImagePartType.Png),
            _ => throw new InvalidOperationException("装饰图只能挂在页眉或页脚部件上"),
        };
        using (var stream = File.OpenRead(imagePath))
        {
            imagePart.FeedData(stream);
        }
        var relationshipId = container.GetIdOfPart(imagePart);

        var extent = new DW.Extent { Cx = CmToEmu(widthCm), Cy = CmToEmu(heightCm) };
        var picture = new PIC.Picture(
            new PIC.NonVisualPictureProperties(
                new PIC.NonVisualDrawingProperties { Id = drawingId, Name = name },
                new PIC.NonVisualPictureDrawingProperties()),
            new PIC.BlipFill(
                new A.Blip { Embed = relationshipId, CompressionState = A.BlipCompressionValues.Print },
                new A.Stretch(new A.FillRectangle())),
            new PIC.ShapeProperties(
                new A.Transform2D(
                    new A.Offset { X = 0L, Y = 0L },
                    new A.Extents { Cx = extent.Cx, Cy = extent.Cy }),
                new A.PresetGeometry(new A.AdjustValueList()) { Preset = A.ShapeTypeValues.Rectangle }));

        // 子元素顺序由 schema 强制：
        // simplePos -> positionH -> positionV -> extent -> effectExtent -> wrap -> docPr -> cNvGraphicFramePr -> graphic
        var anchor = new DW.Anchor(
            new DW.SimplePosition { X = 0L, Y = 0L },
            new DW.HorizontalPosition(new DW.PositionOffset(CmToEmu(xCm).ToString(CultureInfo.InvariantCulture)))
            { RelativeFrom = DW.HorizontalRelativePositionValues.Page },
            new DW.VerticalPosition(new DW.PositionOffset(CmToEmu(yCm).ToString(CultureInfo.InvariantCulture)))
            { RelativeFrom = DW.VerticalRelativePositionValues.Page },
            extent,
            new DW.EffectExtent { LeftEdge = 0L, TopEdge = 0L, RightEdge = 0L, BottomEdge = 0L },
            new DW.WrapNone(),
            new DW.DocProperties { Id = drawingId, Name = name },
            new DW.NonVisualGraphicFrameDrawingProperties(new A.GraphicFrameLocks { NoChangeAspect = true }),
            new A.Graphic(new A.GraphicData(picture)
            { Uri = "http://schemas.openxmlformats.org/drawingml/2006/picture" }))
        {
            DistanceFromTop = 0U,
            DistanceFromBottom = 0U,
            DistanceFromLeft = 0U,
            DistanceFromRight = 0U,
            SimplePos = false,
            RelativeHeight = zIndex,
            BehindDoc = true,
            Locked = false,
            LayoutInCell = true,
            AllowOverlap = true,
        };
        return new Wp.Run(new Wp.Drawing(anchor));
    }

    /// <summary>页眉页脚文字块的基础段落：零间距、单倍行距，对齐由调用方给定。</summary>
    static Wp.Paragraph CreateChromeParagraph(string alignment)
    {
        return new Wp.Paragraph(new Wp.ParagraphProperties(
            new Wp.SpacingBetweenLines { Before = "0", After = "0", Line = "240", LineRule = Wp.LineSpacingRuleValues.Auto },
            new Wp.Justification { Val = Alignment(alignment) }));
    }

    /// <summary>
    /// 把一段文字放进锚定浮动文本框，相对纸张绝对定位。
    ///
    /// 用文本框而不是浮动表格或段落框架：后两者的 tblpPr / framePr 定位在
    /// docx-editor.dev 里不生效（实测水平偏移被完全忽略），只有 wp:anchor
    /// 是精确的 —— 和装饰图共用同一套定位机制，两者才能对齐。
    /// 文本框透明无边框，文字仍是可编辑、可搜索的原生 run。
    /// </summary>
    static Wp.Run CreateChromeTextBox(ChromeTextBox box, Wp.Paragraph paragraph, uint drawingId, string name)
    {
        var widthCm = Math.Max(0.1, box.EndCm - box.StartCm);
        var heightCm = Math.Max(0.1, box.HeightCm);
        var extent = new DW.Extent { Cx = CmToEmu(widthCm), Cy = CmToEmu(heightCm) };

        var shape = new Wps.WordprocessingShape(
            new Wps.NonVisualDrawingShapeProperties { TextBox = true },
            new Wps.ShapeProperties(
                new A.Transform2D(
                    new A.Offset { X = 0L, Y = 0L },
                    new A.Extents { Cx = extent.Cx, Cy = extent.Cy }),
                new A.PresetGeometry(new A.AdjustValueList()) { Preset = A.ShapeTypeValues.Rectangle },
                new A.NoFill()),
            new Wps.TextBoxInfo2(new Wp.TextBoxContent(paragraph)),
            // anchor=ctr 让文字在框内垂直居中；四边内边距清零，位置完全由 box 决定
            new Wps.TextBodyProperties
            {
                Rotation = 0,
                Anchor = A.TextAnchoringTypeValues.Center,
                LeftInset = 0,
                TopInset = 0,
                RightInset = 0,
                BottomInset = 0,
            });

        var anchor = new DW.Anchor(
            new DW.SimplePosition { X = 0L, Y = 0L },
            new DW.HorizontalPosition(new DW.PositionOffset(CmToEmu(box.StartCm).ToString(CultureInfo.InvariantCulture)))
            { RelativeFrom = DW.HorizontalRelativePositionValues.Page },
            new DW.VerticalPosition(new DW.PositionOffset(CmToEmu(box.TopCm).ToString(CultureInfo.InvariantCulture)))
            { RelativeFrom = DW.VerticalRelativePositionValues.Page },
            extent,
            new DW.EffectExtent { LeftEdge = 0L, TopEdge = 0L, RightEdge = 0L, BottomEdge = 0L },
            new DW.WrapNone(),
            new DW.DocProperties { Id = drawingId, Name = name },
            new DW.NonVisualGraphicFrameDrawingProperties(),
            new A.Graphic(new A.GraphicData(shape)
            { Uri = "http://schemas.microsoft.com/office/word/2010/wordprocessingShape" }))
        {
            DistanceFromTop = 0U,
            DistanceFromBottom = 0U,
            DistanceFromLeft = 0U,
            DistanceFromRight = 0U,
            SimplePos = false,
            RelativeHeight = drawingId,
            // 文字要压在装饰之上，不能置于文字层下方
            BehindDoc = false,
            Locked = false,
            LayoutInCell = true,
            AllowOverlap = true,
        };
        return new Wp.Run(new Wp.Drawing(anchor));
    }

    /// <summary>浮动表格锚点和末尾必需段落，仅占 1 twip，可同时承载装饰底图。</summary>
    static Wp.Paragraph CreateChromeAnchor(IEnumerable<OpenXmlElement>? children = null)
    {
        var paragraph = CreateChromeParagraph("左对齐");
        WordStructure.SetSingleChild(paragraph.ParagraphProperties!, new Wp.SpacingBetweenLines
        {
            Before = "0", After = "0", Line = "1", LineRule = Wp.LineSpacingRuleValues.Exact,
        });
        if (children is not null) paragraph.Append(children);
        paragraph.AppendChild(new Wp.Run(new Wp.RunProperties(new Wp.FontSize { Val = "1" }), new Wp.Text("")));
        return paragraph;
    }

    /// <summary>按样式分区排版页眉标题和短标记，普通页眉保持段落排版。</summary>
    static IEnumerable<OpenXmlElement> CreateHeaderContent(FormatReader format, ChromeAssets chrome, HeaderPart headerPart)
    {
        var page = format.Section("page");
        var text = format.Text(page, "header_text", "").Trim();
        // 短标记只有 band 样式用得上（前端输入框也只在 band 下显示），
        // 其余样式不得把它并进正文，否则切换样式后会多出改不掉的文字。
        var badge = format.Text(page, "header_badge_text", "").Trim();
        if (badge.Length > 4) badge = badge[..4];

        var layout = chrome.HeaderText;
        var color = layout is not null && layout.Color.Length > 0
            ? Color(layout.Color, "536176")
            : Color(format.Text(page, "header_color", "#536176"), "536176");
        var bold = layout?.Bold ?? false;
        var alignment = layout is not null && layout.Align.Length > 0
            ? layout.Align
            : format.Text(page, "header_alignment", "居中对齐");

        var paragraph = CreateChromeParagraph(alignment);
        var decoration = new List<OpenXmlElement>();
        if (chrome.HasHeaderImage)
        {
            decoration.Add(CreateAnchoredPicture(
                headerPart,
                chrome.HeaderImagePath,
                901U,
                "HeaderDecoration",
                ResolvePaperSize(format).Width,
                chrome.HeaderHeightCm,
                0,
                0,
                10U));
        }

        var font = format.Text(page, "header_font", "宋体");
        var size = FontHalfPoints(format.Text(page, "header_size", "小五"));
        paragraph.AppendChild(CreateRun(text, font, size, color, bold, false));
        if (layout?.Box is { } box)
        {
            // 装饰与各文字块都是浮动对象，全部挂在同一个 1 twip 高的段落上，
            // 页眉区因此不被撑高，位置完全由各自的 anchor 决定。
            var floats = new List<OpenXmlElement>(decoration);
            if (layout.Badge?.Box is { } badgeBox && badge.Length > 0)
            {
                var badgeParagraph = CreateChromeParagraph(layout.Badge.Align);
                badgeParagraph.AppendChild(CreateRun(
                    badge, font, size, Color(layout.Badge.Color, "FFFFFF"), layout.Badge.Bold, false));
                floats.Add(CreateChromeTextBox(badgeBox, badgeParagraph, 911U, "HeaderBadgeText"));
            }
            floats.Add(CreateChromeTextBox(box, paragraph, 912U, "HeaderText"));
            return [CreateChromeAnchor(floats)];
        }
        paragraph.Append(decoration);
        return [paragraph];
    }

    /// <summary>页脚：装饰走锚定图，文字与 PAGE 域仍是原生 run；页码底色用 run 级底纹自动贴合宽度。</summary>
    static IEnumerable<OpenXmlElement> CreateFooterContent(FormatReader format, ChromeAssets chrome, FooterPart footerPart)
    {
        var page = format.Section("page");
        var layout = chrome.FooterText;

        var font = format.Text(page, "footer_font", "宋体");
        var size = FontHalfPoints(format.Text(page, "footer_size", "小五"));
        var textColor = layout is not null && layout.Color.Length > 0
            ? Color(layout.Color, "536176")
            : Color(format.Text(page, "footer_color", "#536176"), "536176");

        var paragraph = CreateChromeParagraph(layout?.Align ?? format.Text(page, "footer_alignment", "居中对齐"));
        var pageParagraph = CreateChromeParagraph(layout?.PageNumberAlign ?? "居中对齐");
        var decoration = new List<OpenXmlElement>();
        if (chrome.HasFooterImage)
        {
            decoration.Add(CreateAnchoredPicture(
                footerPart,
                chrome.FooterImagePath,
                902U,
                "FooterDecoration",
                ResolvePaperSize(format).Width,
                chrome.FooterHeightCm,
                0,
                chrome.FooterTopCm,
                20U));
        }

        var footerEnabled = format.Bool(page, "footer_enabled", false);
        var pageNumberEnabled = format.Bool(page, "page_number_enabled", false);

        if (footerEnabled)
        {
            var footerText = format.Text(page, "footer_text", "").Trim();
            if (footerText.Length > 0)
            {
                paragraph.AppendChild(CreateRun(footerText, font, size, textColor, false, false));
            }
        }
        if (pageNumberEnabled)
        {
            var pageColor = layout is not null && layout.PageNumberColor.Length > 0
                ? Color(layout.PageNumberColor, "536176")
                : textColor;
            AppendPageNumber(
                pageParagraph,
                format.Text(page, "page_number_format", "第{page}页"),
                format.Integer(page, "page_number_pad", 0),
                font,
                size,
                pageColor,
                layout?.PageNumberBold ?? false);

            // 页码文字沿用原生 run 底纹，和所在区域的装饰底色叠加。
            var shading = layout?.PageNumberShading ?? "";
            if (shading.Length > 0)
            {
                var fill = Color(shading, "536176");
                foreach (var run in pageParagraph.Elements<Wp.Run>())
                {
                    // w:rPr 子元素顺序由 schema 强制，shd 排在 sz/szCs 之后
                    run.RunProperties?.AppendChild(new Wp.Shading
                    {
                        Val = Wp.ShadingPatternValues.Clear,
                        Color = "auto",
                        Fill = fill,
                    });
                }
            }
        }
        if (layout?.Box is { } box)
        {
            // 收集所有浮动对象，最后统一挂到一个 1 twip 高的段落上
            var blocks = new List<OpenXmlElement>();
            if (layout.PageNumberBox is { } pageBox)
            {
                // 分区样式：正文与页码各占一块，页码块对准装饰里的色块
                if (paragraph.Elements<Wp.Run>().Any())
                {
                    blocks.Add(CreateChromeTextBox(box, paragraph, 921U, "FooterText"));
                }
                if (pageNumberEnabled)
                {
                    blocks.Add(CreateChromeTextBox(pageBox, pageParagraph, 922U, "FooterPageNumber"));
                }
            }
            else
            {
                // 不分区（rules）：正文与页码合排在同一块里，保持原来的居中一行
                if (paragraph.Elements<Wp.Run>().Any() && pageNumberEnabled)
                {
                    paragraph.AppendChild(CreateRun("    ", font, size, textColor, false, false));
                }
                foreach (var run in pageParagraph.Elements<Wp.Run>().ToArray())
                {
                    WordStructure.AppendTo(run, paragraph);
                }
                if (paragraph.Elements<Wp.Run>().Any())
                {
                    blocks.Add(CreateChromeTextBox(box, paragraph, 921U, "FooterText"));
                }
            }
            blocks.InsertRange(0, decoration);
            return [CreateChromeAnchor(blocks)];
        }
        if (paragraph.Elements<Wp.Run>().Any() && pageNumberEnabled)
        {
            paragraph.AppendChild(CreateRun("    ", font, size, textColor, false, false));
        }
        foreach (var run in pageParagraph.Elements<Wp.Run>().ToArray())
        {
            WordStructure.AppendTo(run, paragraph);
        }
        paragraph.Append(decoration);
        if (!paragraph.Elements<Wp.Run>().Any()) paragraph.AppendChild(new Wp.Run(new Wp.Text("")));
        return [paragraph];
    }

    /// <summary>把格式字符串中的 {page} 替换为 Word 页码域。</summary>
    static void AppendPageNumber(
        Wp.Paragraph paragraph,
        string format,
        int pad,
        string font,
        int size,
        string color,
        bool bold = false)
    {
        if (format.Length == 0) format = "第{page}页";
        var markerIndex = format.IndexOf("{page}", StringComparison.Ordinal);
        if (markerIndex < 0)
        {
            paragraph.AppendChild(CreateRun(format, font, size, color, bold, false));
            return;
        }
        var prefix = format[..markerIndex];
        var suffix = format[(markerIndex + 6)..];
        if (prefix.Length > 0) paragraph.AppendChild(CreateRun(prefix, font, size, color, bold, false));

        paragraph.AppendChild(CreateFieldRun(Wp.FieldCharValues.Begin, font, size, color, bold));
        var picture = pad > 0 ? $" \\# \"{new string('0', Math.Clamp(pad, 1, 6))}\"" : "";
        var codeRun = CreateRun($" PAGE{picture} ", font, size, color, bold, false);
        var codeText = codeRun.GetFirstChild<Wp.Text>();
        if (codeText is not null)
        {
            WordStructure.Remove(codeText);
            codeRun.AppendChild(new Wp.FieldCode($" PAGE{picture} ") { Space = SpaceProcessingModeValues.Preserve });
        }
        paragraph.AppendChild(codeRun);
        paragraph.AppendChild(CreateFieldRun(Wp.FieldCharValues.Separate, font, size, color, bold));
        paragraph.AppendChild(CreateRun(pad > 0 ? new string('0', Math.Clamp(pad, 1, 6)) : "1", font, size, color, bold, false));
        paragraph.AppendChild(CreateFieldRun(Wp.FieldCharValues.End, font, size, color, bold));
        if (suffix.Length > 0) paragraph.AppendChild(CreateRun(suffix, font, size, color, bold, false));
    }

    static Wp.Run CreateFieldRun(Wp.FieldCharValues type, string font, int size, string color, bool bold = false)
    {
        var run = CreateRun("", font, size, color, bold, false);
        WordStructure.RemoveChildren<Wp.Text>(run);
        run.AppendChild(new Wp.FieldChar { FieldCharType = type });
        return run;
    }

    /// <summary>打开已转换文档，对各类块应用模板中的直接格式。</summary>
    static void ApplyFormatting(WordprocessingDocument document, FormatReader format, IReadOnlyList<TableSpec> tableSpecs, bool rangeOnly = false)
    {
        var mainPart = document.MainDocumentPart ?? throw new InvalidOperationException("Word 缺少正文部件");
        var content = mainPart.Document.Body ?? throw new InvalidOperationException("Word 缺少正文");
        var tableCaptions = content.Elements<Wp.Paragraph>()
            .Where(paragraph => paragraph.InnerText.Contains(TableCaptionMarker, StringComparison.Ordinal))
            .ToHashSet();

        foreach (var paragraph in content.Descendants<Wp.Paragraph>())
        {
            if (paragraph.Ancestors<Wp.TableCell>().Any()) continue;
            ApplyParagraph(paragraph, format);
        }
        ApplyTables(content, format, tableSpecs);
        ApplyNumbering(mainPart, format, rangeOnly ? IsolateNumbering(mainPart, content) : null);
        // 页框和一级标题通栏沿用现有互斥规则；整本导出的分栏在页面范围合并后应用。
        if (ChapterFrameEnabled(format)) ApplyChapterFrames(content, format, tableCaptions);
        else if (!rangeOnly) ApplyTwoColumnHeadingSections(mainPart, content, format);
        if (!rangeOnly) RemoveLeadingPageBreak(content);
        mainPart.Document.Save();
    }

    /// <summary>依据临时标记区分标题、正文、列表和图注。</summary>
    static void ApplyParagraph(Wp.Paragraph paragraph, FormatReader format)
    {
        var text = paragraph.InnerText;
        for (var level = 1; level <= 6; level += 1)
        {
            var marker = $"{HeadingMarker}{level}:";
            if (!text.Contains(marker, StringComparison.Ordinal)) continue;
            RemoveMarker(paragraph, marker);
            ApplyHeading(paragraph, format, level);
            return;
        }
        if (text.Contains(TableCaptionMarker, StringComparison.Ordinal))
        {
            RemoveMarker(paragraph, TableCaptionMarker);
            ApplyCaption(paragraph, format, format.Section("table"), keepNext: true);
            return;
        }
        if (text.Contains(FigureCaptionMarker, StringComparison.Ordinal))
        {
            RemoveMarker(paragraph, FigureCaptionMarker);
            ApplyCaption(paragraph, format, format.Section("image"), keepNext: false);
            return;
        }
        if (paragraph.Descendants<Wp.Drawing>().Any())
        {
            SetParagraphLayout(paragraph, Alignment(format.Text(format.Section("image"), "alignment", "居中对齐")), 0, 0, 1, 0);
            SetImageKeepWithCaption(paragraph);
            return;
        }

        var isList = text.Contains(UnorderedListMarker, StringComparison.Ordinal)
            || text.Contains(OrderedListMarker, StringComparison.Ordinal)
            || paragraph.ParagraphProperties?.NumberingProperties is not null;
        RemoveMarker(paragraph, UnorderedListMarker);
        RemoveMarker(paragraph, OrderedListMarker);
        ApplyBody(paragraph, format, isList);
    }

    /// <summary>应用六级标题的字号、字体、颜色、间距和章节边框。</summary>
    static void ApplyHeading(Wp.Paragraph paragraph, FormatReader format, int level)
    {
        var heading = format.Heading(level);
        var halfPoints = FontHalfPoints(format.Text(heading, "size", level == 1 ? "小二" : level == 2 ? "四号" : "小四"));
        ApplyHeadingLook(paragraph, format, level, CharsToTwips(format.Number(heading, "first_line_indent_chars", 0), halfPoints));
        var properties = EnsureParagraphProperties(paragraph);
        WordStructure.SetSingleChild(properties, new Wp.ParagraphStyleId { Val = $"Heading{level}" });
        WordStructure.SetSingleChild(properties, new Wp.KeepNext());
        WordStructure.SetSingleChild(properties, new Wp.OutlineLevel { Val = level - 1 });
        if (level == 1 && format.Bool(format.Root, "heading_level1_page_break_before", false))
        {
            WordStructure.SetSingleChild(properties, new Wp.PageBreakBefore());
        }
        else
        {
            WordStructure.RemoveChildren<Wp.PageBreakBefore>(properties);
        }
        ClearHeadingBorder(properties);
    }

    /// <summary>
    /// 统一商务模版章节、附后证明材料章节与外部 Word 章节的标题段样式：
    /// 切换为导出模板的 Heading1~6 样式并彻底清理原件遗留的段落缩进、制表位、段落标记格式与字符修饰，
    /// 仅保留 ImportChapter 已计算好的段前分页、有效自动编号及分节属性；开启章节页框时同步标题底纹与闭合边线。
    /// </summary>
    static void ApplyUnifiedHeading(Wp.Paragraph paragraph, FormatReader format, int level)
    {
        var clampedLevel = Math.Clamp(level, 1, 6);
        var heading = format.Heading(clampedLevel);
        var halfPoints = FontHalfPoints(format.Text(heading, "size", clampedLevel == 1 ? "小二" : clampedLevel == 2 ? "四号" : "小四"));
        var properties = EnsureParagraphProperties(paragraph);
        var pageBreakBefore = properties.PageBreakBefore?.CloneNode(true) as Wp.PageBreakBefore;
        var activeNumPr = properties.NumberingProperties is { } numPr && (numPr.NumberingId?.Val?.Value ?? 0) != 0
            ? (Wp.NumberingProperties)numPr.CloneNode(true)
            : null;
        var sectPr = properties.SectionProperties?.CloneNode(true) as Wp.SectionProperties;

        WordStructure.ClearContent(properties);
        WordStructure.SetSingleChild(properties, new Wp.ParagraphStyleId { Val = $"Heading{clampedLevel}" });
        WordStructure.SetSingleChild(properties, new Wp.KeepNext());
        if (pageBreakBefore is not null) WordStructure.SetSingleChild(properties, pageBreakBefore);
        if (activeNumPr is not null) WordStructure.SetSingleChild(properties, activeNumPr);
        WordStructure.SetSingleChild(properties, new Wp.OutlineLevel { Val = clampedLevel - 1 });
        if (sectPr is not null) WordStructure.SetSingleChild(properties, sectPr);

        ApplyHeadingLook(paragraph, format, clampedLevel, CharsToTwips(format.Number(heading, "first_line_indent_chars", 0), halfPoints), resetRunDecorations: true);
        if (!ChapterFrameEnabled(format)) return;

        var border = format.Section("heading_border");
        ApplyChapterFrameParagraph(
            paragraph,
            Color(format.Text(border, "border_color", "#cfd8ee"), "CFD8EE"),
            Color(format.ArrayText(border, "level_cell_colors", clampedLevel - 1, "#ffffff"), "FFFFFF"),
            topLine: true,
            bottomLine: true,
            topLineSpacePt: (uint)Math.Max(0, Math.Round(format.Number(border, "heading_top_border_space_pt", ChapterFrameLineSpacePt))),
            bottomLineSpacePt: (uint)Math.Max(0, Math.Round(format.Number(border, "heading_bottom_border_space_pt", ChapterFrameLineSpacePt))));
        if (!format.Bool(border, "include_headings", true))
        {
            WordStructure.RemoveChildren<Wp.ParagraphBorders>(properties);
        }
    }

    /// <summary>
    /// 标题外观：对齐、段前段后、行距、缩进，以及字体、字号、颜色、加粗。程序标题和统一后的商务/外部章节标题共用；
    /// resetRunDecorations 为 true 时重建干净的标题文本块属性（仅保留上下标），清除原件残留字符样式、下划线与字距。
    /// </summary>
    static void ApplyHeadingLook(Wp.Paragraph paragraph, FormatReader format, int level, int firstLineTwips, bool resetRunDecorations = false)
    {
        var heading = format.Heading(level);
        var font = format.Text(heading, "font", level <= 5 ? "黑体" : "宋体");
        var halfPoints = FontHalfPoints(format.Text(heading, "size", level == 1 ? "小二" : level == 2 ? "四号" : "小四"));
        var color = Color(format.Text(heading, "text_color", "#243048"), "243048");
        var bold = format.Bool(heading, "bold", false);
        SetParagraphLayout(
            paragraph,
            Alignment(format.Text(heading, "alignment", level == 1 ? "居中对齐" : "两端对齐")),
            format.Number(heading, "spacing_before_pt", level <= 3 ? 10 : 5),
            format.Number(heading, "spacing_after_pt", level <= 3 ? 10 : 5),
            format.Number(heading, "line_spacing", 1),
            firstLineTwips);
        if (resetRunDecorations)
        {
            foreach (var run in paragraph.Descendants<Wp.Run>())
            {
                var vertAlign = run.RunProperties?.VerticalTextAlignment?.CloneNode(true) as Wp.VerticalTextAlignment;
                var properties = run.RunProperties ?? run.PrependChild(new Wp.RunProperties());
                WordStructure.ClearContent(properties);
                properties.AppendChild(new Wp.RunFonts { Ascii = font, HighAnsi = font, EastAsia = font, ComplexScript = font });
                if (bold)
                {
                    properties.Append(new Wp.Bold(), new Wp.BoldComplexScript());
                }
                properties.Append(
                    new Wp.Color { Val = color },
                    new Wp.FontSize { Val = halfPoints.ToString(CultureInfo.InvariantCulture) },
                    new Wp.FontSizeComplexScript { Val = halfPoints.ToString(CultureInfo.InvariantCulture) });
                if (vertAlign is not null) properties.AppendChild(vertAlign);
            }
            return;
        }
        ApplyRuns(paragraph, font, halfPoints, color, bold, null);
    }

    /// <summary>
    /// 清掉标题段落自带的边框与底纹。
    /// 章节页框的边框和底纹由 ApplyChapterFrames 统一设置，避免重复画框。
    /// </summary>
    static void ClearHeadingBorder(Wp.ParagraphProperties properties)
    {
        WordStructure.RemoveChildren<Wp.ParagraphBorders>(properties);
        WordStructure.RemoveChildren<Wp.Shading>(properties);
    }

    /// <summary>应用正文格式；列表保留编号缩进，不再使用首行缩进。</summary>
    static void ApplyBody(Wp.Paragraph paragraph, FormatReader format, bool isList)
    {
        var body = format.Section("body_text");
        var halfPoints = FontHalfPoints(format.Text(body, "size", "小四"));
        SetParagraphLayout(
            paragraph,
            Alignment(format.Text(body, "alignment", "左对齐")),
            CreateBodySpacing(format),
            isList ? 0 : CharsToTwips(format.Number(body, "first_line_indent_chars", 2), halfPoints));
        ApplyRuns(paragraph, format.Text(body, "font", "宋体"), halfPoints, null, null, null);
    }

    /// <summary>应用表题或图注的字体、对齐、粗斜体。</summary>
    static void ApplyCaption(Wp.Paragraph paragraph, FormatReader format, JsonElement style, bool keepNext)
    {
        SetParagraphLayout(
            paragraph,
            Alignment(format.Text(style, "caption_alignment", "居中对齐")),
            0,
            4,
            1,
            0);
        ApplyRuns(
            paragraph,
            format.Text(style, "caption_font", "宋体"),
            FontHalfPoints(format.Text(style, "caption_size", "小五")),
            null,
            format.Bool(style, "caption_bold", false),
            format.Bool(style, "caption_italic", false));
        var properties = EnsureParagraphProperties(paragraph);
        WordStructure.RemoveChildren<Wp.KeepNext>(properties);
        if (keepNext) properties.AddChild(new Wp.KeepNext(), throwOnError: true);
    }

    /// <summary>按源 HTML 的表格顺序设置边框、宽度、内边距和单元格角色。</summary>
    static void ApplyTables(
        Wp.Body content,
        FormatReader format,
        IReadOnlyList<TableSpec> tableSpecs)
    {
        var tables = content.Descendants<Wp.Table>().ToList();
        for (var tableIndex = 0; tableIndex < tables.Count; tableIndex += 1)
        {
            var table = tables[tableIndex];
            var spec = tableIndex < tableSpecs.Count ? tableSpecs[tableIndex] : null;
            var columnWidths = ApplyTableProperties(table, format);
            var rows = table.Elements<Wp.TableRow>().ToList();
            for (var rowIndex = 0; rowIndex < rows.Count; rowIndex += 1)
            {
                var rowProperties = rows[rowIndex].GetFirstChild<Wp.TableRowProperties>()
                    ?? rows[rowIndex].PrependChild(new Wp.TableRowProperties());
                // 只有表头行禁止跨页；正文行一律允许拆行，否则一行高过整页就再也排不下，
                // 页框里的超长表格会整块被推走，在上一页留下大段空白。
                WordStructure.RemoveChildren<Wp.CantSplit>(rowProperties);
                WordStructure.RemoveChildren<Wp.TableHeader>(rowProperties);
                if (spec is not null && rowIndex < spec.Rows.Count && spec.Rows[rowIndex].IsHeaderRow)
                {
                    // 追加两项行属性，避免 AddChild 写入重复表头时覆盖不可拆分设置。
                    rowProperties.Append(new Wp.CantSplit(), new Wp.TableHeader());
                }
                var cells = rows[rowIndex].Elements<Wp.TableCell>().ToList();
                var column = 0;
                for (var cellIndex = 0; cellIndex < cells.Count; cellIndex += 1)
                {
                    var role = spec is not null
                        && rowIndex < spec.Rows.Count
                        && cellIndex < spec.Rows[rowIndex].Cells.Count
                            ? spec.Rows[rowIndex].Cells[cellIndex]
                            : CellRole.Body;
                    column = ApplyTableCell(cells[cellIndex], format, role, columnWidths, column);
                }
            }
        }
    }

    /// <summary>计算表格展开合并单元格后的逻辑列数。</summary>
    static int GetTableLogicalColumnCount(Wp.Table table)
    {
        var gridCols = table.GetFirstChild<Wp.TableGrid>()?.Elements<Wp.GridColumn>().Count() ?? 0;
        var rowCols = table.Elements<Wp.TableRow>()
            .Select(row => row.Elements<Wp.TableCell>()
                .Sum(cell => Math.Max(1, cell.TableCellProperties?.GridSpan?.Val?.Value ?? 1)))
            .DefaultIfEmpty(0)
            .Max();
        return Math.Max(gridCols, rowCols);
    }

    /// <summary>按总栏宽均分逻辑列宽（单位 twips），余数补在末列，保证各列均为正整数且总和与栏宽一致。</summary>
    static int[] BuildUniformColumnWidths(int totalWidth, int columnCount)
    {
        var count = Math.Max(1, columnCount);
        var safeTotal = Math.Max(count, totalWidth);
        var baseWidth = safeTotal / count;
        var widths = new int[count];
        for (var index = 0; index < count - 1; index += 1)
        {
            widths[index] = baseWidth;
        }
        widths[count - 1] = safeTotal - baseWidth * (count - 1);
        return widths;
    }

    /// <summary>覆盖 HTML 转换器的默认表格轮廓，使用模板配置；逻辑列数 ≥ 8 列的宽表自动将单元格左右内边距收窄为 2pt（不改变字号），满宽顶层表同步写入列网格宽度。</summary>
    static int[]? ApplyTableProperties(Wp.Table table, FormatReader format)
    {
        var style = format.Section("table");
        var properties = table.GetFirstChild<Wp.TableProperties>() ?? table.PrependChild(new Wp.TableProperties());
        WordStructure.ClearContent(properties);
        var fullWidth = format.Bool(style, "full_width", true);
        var columnCount = Math.Max(1, GetTableLogicalColumnCount(table));
        // 满宽表格按栏宽 100%，用户在 Word 里改页边距或分栏后随之调整；嵌套表格相对父单元格。
        // 依赖 AddDocumentSettings 的兼容模式 15：外沿正好落在页边距上，不再外扩单元格边距。
        properties.AppendChild(new Wp.TableWidth
        {
            Type = fullWidth ? Wp.TableWidthUnitValues.Pct : Wp.TableWidthUnitValues.Auto,
            Width = fullWidth ? "5000" : "0",
        });

        var borderColor = Color(format.Text(style, "border_color", "#dcdff6"), "DCDFF6");
        var borderSize = (uint)Math.Clamp((int)Math.Round(format.Number(style, "border_width", 1) * 8), 0, 96);
        properties.AppendChild(new Wp.TableBorders(
            CreateTableBorder<Wp.TopBorder>(borderColor, borderSize),
            CreateTableBorder<Wp.LeftBorder>(borderColor, borderSize),
            CreateTableBorder<Wp.BottomBorder>(borderColor, borderSize),
            CreateTableBorder<Wp.RightBorder>(borderColor, borderSize),
            CreateTableBorder<Wp.InsideHorizontalBorder>(borderColor, borderSize),
            CreateTableBorder<Wp.InsideVerticalBorder>(borderColor, borderSize)));
        properties.AppendChild(new Wp.TableLayout
        {
            Type = fullWidth ? Wp.TableLayoutValues.Fixed : Wp.TableLayoutValues.Autofit,
        });

        var padding = Math.Max(0, (int)Math.Round(format.Number(style, "cell_padding_pt", 6) * 20));
        var horizontalPadding = columnCount >= 8
            ? Math.Min(padding, (int)Math.Round(2 * 20.0))
            : padding;
        properties.AppendChild(new Wp.TableCellMarginDefault(
            new Wp.TopMargin { Width = padding.ToString(CultureInfo.InvariantCulture), Type = Wp.TableWidthUnitValues.Dxa },
            new Wp.TableCellLeftMargin { Width = (short)Math.Min(short.MaxValue, horizontalPadding), Type = Wp.TableWidthValues.Dxa },
            new Wp.BottomMargin { Width = padding.ToString(CultureInfo.InvariantCulture), Type = Wp.TableWidthUnitValues.Dxa },
            new Wp.TableCellRightMargin { Width = (short)Math.Min(short.MaxValue, horizontalPadding), Type = Wp.TableWidthValues.Dxa }));

        if (!fullWidth || table.Parent is not Wp.Body) return null;
        var columnWidths = BuildUniformColumnWidths(ContentWidthTwips(format), columnCount);
        var grid = new Wp.TableGrid(columnWidths.Select(width =>
            new Wp.GridColumn { Width = width.ToString(CultureInfo.InvariantCulture) }));
        WordStructure.SetSingleChild(table, grid);
        return columnWidths;
    }

    /// <summary>应用表头、首列或普通单元格的独立样式，并按所跨网格列写入单元格宽度。</summary>
    static int ApplyTableCell(
        Wp.TableCell cell,
        FormatReader format,
        CellRole role,
        int[]? columnWidths,
        int column)
    {
        var table = format.Section("table");
        var style = format.Child(table, role switch
        {
            CellRole.Header => "header_row",
            CellRole.FirstColumn => "first_column",
            _ => "body_cell",
        });
        var properties = cell.GetFirstChild<Wp.TableCellProperties>() ?? cell.PrependChild(new Wp.TableCellProperties());
        var span = Math.Max(1, properties.GridSpan?.Val?.Value ?? 1);
        var endColumn = column + span;
        if (columnWidths is not null)
        {
            var spannedWidth = 0;
            for (var colIndex = column; colIndex < endColumn; colIndex += 1)
            {
                spannedWidth += columnWidths[Math.Min(colIndex, columnWidths.Length - 1)];
            }
            WordStructure.SetSingleChild(properties, new Wp.TableCellWidth
            {
                Type = Wp.TableWidthUnitValues.Dxa,
                Width = Math.Max(1, spannedWidth).ToString(CultureInfo.InvariantCulture),
            });
        }
        else
        {
            WordStructure.RemoveChildren<Wp.TableCellWidth>(properties);
        }

        WordStructure.SetSingleChild(properties, new Wp.Shading
        {
            Val = Wp.ShadingPatternValues.Clear,
            Fill = Color(format.Text(style, "background_color", role == CellRole.Header ? "#eef5ff" : "#ffffff"), "FFFFFF"),
        });

        foreach (var paragraph in cell.Descendants<Wp.Paragraph>()
            .Where(item => ReferenceEquals(item.Ancestors<Wp.TableCell>().FirstOrDefault(), cell)))
        {
            var text = paragraph.InnerText;
            if (text.Contains(TableCaptionMarker, StringComparison.Ordinal))
            {
                RemoveMarker(paragraph, TableCaptionMarker);
                ApplyCaption(paragraph, format, format.Section("table"), keepNext: true);
                continue;
            }
            if (text.Contains(FigureCaptionMarker, StringComparison.Ordinal))
            {
                RemoveMarker(paragraph, FigureCaptionMarker);
                ApplyCaption(paragraph, format, format.Section("image"), keepNext: false);
                continue;
            }
            if (paragraph.Descendants<Wp.Drawing>().Any())
            {
                SetParagraphLayout(paragraph, Alignment(format.Text(format.Section("image"), "alignment", "居中对齐")), 0, 0, 1, 0);
                SetImageKeepWithCaption(paragraph);
                continue;
            }

            RemoveMarker(paragraph, UnorderedListMarker);
            RemoveMarker(paragraph, OrderedListMarker);
            SetParagraphLayout(
                paragraph,
                Alignment(format.Text(style, "alignment", role == CellRole.Header ? "居中对齐" : "左对齐")),
                CreateBodySpacing(format, tableCell: true),
                paragraph.ParagraphProperties?.NumberingProperties is null ? 0 : -1);
            ApplyRuns(
                paragraph,
                format.Text(style, "font", role == CellRole.Header ? "黑体" : "宋体"),
                FontHalfPoints(format.Text(style, "size", "小四")),
                Color(format.Text(style, "text_color", "#243048"), "243048"),
                role == CellRole.Header ? true : null,
                null);
        }
        return endColumn;
    }

    /// <summary>将转换器生成的列表编号统一改成模板选择的项目符号和序号。</summary>
    static void ApplyNumbering(MainDocumentPart mainPart, FormatReader format, HashSet<int>? abstractIds = null)
    {
        var numbering = mainPart.NumberingDefinitionsPart?.Numbering;
        if (numbering is null) return;
        var body = format.Section("body_text");
        var halfPoints = FontHalfPoints(format.Text(body, "size", "小四"));
        var indentChars = format.Number(body, "list_indent_chars", 2);
        var framed = ChapterFrameEnabled(format);

        foreach (var abstractNumber in numbering.Elements<Wp.AbstractNum>())
        {
            if (abstractIds is not null && !abstractIds.Contains(abstractNumber.AbstractNumberId!.Value)) continue;
            foreach (var level in abstractNumber.Elements<Wp.Level>())
            {
                var levelIndex = Math.Clamp(level.LevelIndex?.Value ?? 0, 0, 8);
                var currentFormat = level.GetFirstChild<Wp.NumberingFormat>()?.Val?.Value;
                var unordered = currentFormat == Wp.NumberFormatValues.Bullet;
                if (unordered) ApplyUnorderedLevel(level, format.Text(body, "list_style", "disc"), halfPoints);
                else ApplyOrderedLevel(level, format.Text(body, "ordered_list_style", "decimal-dot"), levelIndex);

                var indent = ListLevelIndent(indentChars, levelIndex, halfPoints, framed);
                var paragraphProperties = level.GetFirstChild<Wp.PreviousParagraphProperties>()
                    ?? AddChild(level, new Wp.PreviousParagraphProperties());
                var indentation = new Wp.Indentation { Left = indent.Left.ToString(CultureInfo.InvariantCulture) };
                if (indent.Hanging > 0) indentation.Hanging = indent.Hanging.ToString(CultureInfo.InvariantCulture);
                if (indent.FirstLine > 0) indentation.FirstLine = indent.FirstLine.ToString(CultureInfo.InvariantCulture);
                WordStructure.SetSingleChild(paragraphProperties, indentation);
            }
        }
        numbering.Save();
    }

    /// <summary>
    /// 列表级别的缩进；无页框时与 exportService.cjs 的 getListLevelIndent 保持一致。
    ///
    /// 页框正文位于通栏单元格，左右留白由单元格提供；列表仅保留首行的层级缩进。
    /// </summary>
    static (int Left, int Hanging, int FirstLine) ListLevelIndent(double indentChars, int levelIndex, int halfPoints, bool framed)
    {
        var text = CharsToTwips(indentChars * (levelIndex + 1), halfPoints);
        if (!framed) return (text, Math.Min(text, CharsToTwips(1, halfPoints)), 0);
        return (0, 0, text);
    }

    /// <summary>设置无序列表符号及其字体。</summary>
    static void ApplyUnorderedLevel(Wp.Level level, string style, int halfPoints)
    {
        var marker = style switch
        {
            "none" => ("", "Arial", 1.0),
            "circle" => ("○", "Arial", 0.82),
            "square" => ("■", "Arial", 0.72),
            "diamond" => ("◆", "Arial", 0.72),
            "dash" => ("–", "Arial", 0.9),
            "check" => ("✓", "Segoe UI Symbol", 0.85),
            "arrow" => ("➢", "Segoe UI Symbol", 0.88),
            "sparkle" => ("✧", "Segoe UI Symbol", 0.9),
            _ => ("•", "Arial", 0.75),
        };
        WordStructure.SetSingleChild(level, new Wp.NumberingFormat { Val = Wp.NumberFormatValues.Bullet });
        WordStructure.SetSingleChild(level, new Wp.LevelText { Val = marker.Item1 });
        var runProperties = level.GetFirstChild<Wp.NumberingSymbolRunProperties>()
            ?? AddChild(level, new Wp.NumberingSymbolRunProperties());
        WordStructure.SetSingleChild(runProperties, new Wp.RunFonts
        {
            Ascii = marker.Item2,
            HighAnsi = marker.Item2,
            EastAsia = marker.Item2,
        });
        var markerSize = Math.Max(1, (int)Math.Round(halfPoints * marker.Item3));
        WordStructure.SetSingleChild(runProperties, new Wp.FontSize { Val = markerSize.ToString(CultureInfo.InvariantCulture) });
    }

    /// <summary>设置有序列表的数字、中文、字母或罗马数字格式。</summary>
    static void ApplyOrderedLevel(Wp.Level level, string style, int levelIndex)
    {
        var placeholder = $"%{levelIndex + 1}";
        var (numberFormat, text) = style switch
        {
            "decimal-paren" => (Wp.NumberFormatValues.Decimal, $"{placeholder}）"),
            "decimal-full-paren" => (Wp.NumberFormatValues.Decimal, $"（{placeholder}）"),
            "chinese-dot" => (Wp.NumberFormatValues.ChineseCounting, $"{placeholder}、"),
            "chinese-paren" => (Wp.NumberFormatValues.ChineseCounting, $"（{placeholder}）"),
            "lower-alpha" => (Wp.NumberFormatValues.LowerLetter, $"{placeholder}."),
            "upper-alpha" => (Wp.NumberFormatValues.UpperLetter, $"{placeholder}."),
            "lower-roman" => (Wp.NumberFormatValues.LowerRoman, $"{placeholder}."),
            "upper-roman" => (Wp.NumberFormatValues.UpperRoman, $"{placeholder}."),
            _ => (Wp.NumberFormatValues.Decimal, $"{placeholder}."),
        };
        WordStructure.SetSingleChild(level, new Wp.NumberingFormat { Val = numberFormat });
        WordStructure.SetSingleChild(level, new Wp.LevelText { Val = text });
    }

    /// <summary>设置段落对齐、段前段后、行距和首行缩进。</summary>
    static void SetParagraphLayout(
        Wp.Paragraph paragraph,
        Wp.JustificationValues alignment,
        double beforePoints,
        double afterPoints,
        double lineMultiple,
        int firstLineTwips)
    {
        SetParagraphLayout(paragraph, alignment, CreateSpacing(beforePoints, afterPoints, lineMultiple), firstLineTwips);
    }

    /// <summary>复用段落布局逻辑，允许正文传入原生单位与行距规则。</summary>
    static void SetParagraphLayout(
        Wp.Paragraph paragraph,
        Wp.JustificationValues alignment,
        Wp.SpacingBetweenLines spacing,
        int firstLineTwips)
    {
        var properties = EnsureParagraphProperties(paragraph);
        WordStructure.SetSingleChild(properties, new Wp.Justification { Val = alignment });
        WordStructure.SetSingleChild(properties, spacing);
        if (firstLineTwips < 0) return;
        WordStructure.RemoveChildren<Wp.Indentation>(properties);
        if (firstLineTwips > 0)
        {
            properties.AddChild(new Wp.Indentation
            {
                FirstLine = firstLineTwips.ToString(CultureInfo.InvariantCulture),
            }, throwOnError: true);
        }
    }

    /// <summary>为段落内所有文本运行统一基础字体，同时保留 HTML 粗体等内联标记。</summary>
    static void ApplyRuns(
        Wp.Paragraph paragraph,
        string font,
        int halfPoints,
        string? color,
        bool? bold,
        bool? italic)
    {
        foreach (var run in paragraph.Descendants<Wp.Run>())
        {
            var properties = run.RunProperties ?? run.PrependChild(new Wp.RunProperties());
            WordStructure.SetSingleChild(properties, new Wp.RunFonts
            {
                Ascii = font,
                HighAnsi = font,
                EastAsia = font,
                ComplexScript = font,
            });
            WordStructure.SetSingleChild(properties, new Wp.FontSize { Val = halfPoints.ToString(CultureInfo.InvariantCulture) });
            WordStructure.SetSingleChild(properties, new Wp.FontSizeComplexScript { Val = halfPoints.ToString(CultureInfo.InvariantCulture) });
            if (color is not null) WordStructure.SetSingleChild(properties, new Wp.Color { Val = color });
            if (bold.HasValue)
            {
                WordStructure.RemoveChildren<Wp.Bold>(properties);
                WordStructure.RemoveChildren<Wp.BoldComplexScript>(properties);
                if (bold.Value)
                {
                    properties.AddChild(new Wp.Bold(), throwOnError: true);
                    properties.AddChild(new Wp.BoldComplexScript(), throwOnError: true);
                }
            }
            if (italic.HasValue)
            {
                WordStructure.RemoveChildren<Wp.Italic>(properties);
                WordStructure.RemoveChildren<Wp.ItalicComplexScript>(properties);
                if (italic.Value)
                {
                    properties.AddChild(new Wp.Italic(), throwOnError: true);
                    properties.AddChild(new Wp.ItalicComplexScript(), throwOnError: true);
                }
            }
        }
    }

    /// <summary>建立一个带指定字体属性的普通文本运行。</summary>
    static Wp.Run CreateRun(
        string text,
        string font,
        int halfPoints,
        string color,
        bool bold,
        bool italic)
    {
        var properties = new Wp.RunProperties(
            new Wp.RunFonts { Ascii = font, HighAnsi = font, EastAsia = font, ComplexScript = font });
        if (bold) properties.AppendChild(new Wp.Bold());
        if (italic) properties.AppendChild(new Wp.Italic());
        properties.Append(
            new Wp.Color { Val = color },
            new Wp.FontSize { Val = halfPoints.ToString(CultureInfo.InvariantCulture) },
            new Wp.FontSizeComplexScript { Val = halfPoints.ToString(CultureInfo.InvariantCulture) });
        return new Wp.Run(
            properties,
            new Wp.Text(text) { Space = SpaceProcessingModeValues.Preserve });
    }

    static Wp.StyleRunProperties CreateStyleRunProperties(
        string font,
        int halfPoints,
        bool? bold,
        string? color)
    {
        var properties = new Wp.StyleRunProperties(
            new Wp.RunFonts { Ascii = font, HighAnsi = font, EastAsia = font, ComplexScript = font });
        if (bold == true) properties.AppendChild(new Wp.Bold());
        if (color is not null) properties.AppendChild(new Wp.Color { Val = color });
        properties.Append(
            new Wp.FontSize { Val = halfPoints.ToString(CultureInfo.InvariantCulture) },
            new Wp.FontSizeComplexScript { Val = halfPoints.ToString(CultureInfo.InvariantCulture) });
        return properties;
    }

    static Wp.ParagraphProperties EnsureParagraphProperties(Wp.Paragraph paragraph)
    {
        return paragraph.ParagraphProperties ?? paragraph.PrependChild(new Wp.ParagraphProperties());
    }

    /// <summary>按正文新协议生成间距；单元格只共享行距，保留段前 0、段后 4pt。</summary>
    static Wp.SpacingBetweenLines CreateBodySpacing(FormatReader format, bool tableCell = false)
    {
        var body = format.Section("body_text");
        var beforeInLines = !tableCell && format.Text(body, "spacing_before_unit", "lines") == "lines";
        var afterInLines = !tableCell && format.Text(body, "spacing_after_unit", "lines") == "lines";
        var before = tableCell ? 0 : format.Number(body, "spacing_before", 0);
        var after = tableCell ? 4 : format.Number(body, "spacing_after", 0);
        var mode = format.Text(body, "line_spacing_mode", "multiple");
        var value = format.Number(body, "line_spacing_value", 1.2);
        var line = mode switch
        {
            "single" => 240,
            "one-and-half" => 360,
            "double" => 480,
            "at-least" or "exact" => value * 20,
            _ => value * 240,
        };
        var spacing = new Wp.SpacingBetweenLines
        {
            // 行距只约束到最小原生单位，不用倍数下限抬高合法的固定值或最小值。
            Line = Math.Max(1, (int)Math.Round(line)).ToString(CultureInfo.InvariantCulture),
            LineRule = mode switch
            {
                "at-least" => Wp.LineSpacingRuleValues.AtLeast,
                "exact" => Wp.LineSpacingRuleValues.Exact,
                _ => Wp.LineSpacingRuleValues.Auto,
            },
        };
        // 行单位按百分之一行写入，磅按 twips 写入；同侧不同时设置两种单位。
        var beforeValue = Math.Max(0, (int)Math.Round(before * (beforeInLines ? 100 : 20)));
        var afterValue = Math.Max(0, (int)Math.Round(after * (afterInLines ? 100 : 20)));
        if (beforeInLines) spacing.BeforeLines = beforeValue;
        else spacing.Before = beforeValue.ToString(CultureInfo.InvariantCulture);
        if (afterInLines) spacing.AfterLines = afterValue;
        else spacing.After = afterValue.ToString(CultureInfo.InvariantCulture);
        return spacing;
    }

    /// <summary>保留标题、图注等非正文段落的磅值间距和倍数行距。</summary>
    static Wp.SpacingBetweenLines CreateSpacing(double beforePoints, double afterPoints, double lineMultiple)
    {
        return new Wp.SpacingBetweenLines
        {
            Before = Math.Max(0, (int)Math.Round(beforePoints * 20)).ToString(CultureInfo.InvariantCulture),
            After = Math.Max(0, (int)Math.Round(afterPoints * 20)).ToString(CultureInfo.InvariantCulture),
            Line = Math.Max(1, (int)Math.Round(Math.Max(0.1, lineMultiple) * 240)).ToString(CultureInfo.InvariantCulture),
            LineRule = Wp.LineSpacingRuleValues.Auto,
        };
    }

    /// <summary>从文本节点中清除仅供格式识别的临时标记。</summary>
    static void RemoveMarker(Wp.Paragraph paragraph, string marker)
    {
        foreach (var text in paragraph.Descendants<Wp.Text>())
        {
            if (text.Text.Contains(marker, StringComparison.Ordinal))
            {
                text.Text = text.Text.Replace(marker, "", StringComparison.Ordinal);
            }
        }
    }

    /// <summary>图片后紧跟图注时保持二者同页。</summary>
    static void SetImageKeepWithCaption(Wp.Paragraph paragraph)
    {
        var properties = EnsureParagraphProperties(paragraph);
        WordStructure.RemoveChildren<Wp.KeepNext>(properties);
        var next = paragraph.NextSibling<Wp.Paragraph>();
        if (next?.InnerText.Contains(FigureCaptionMarker, StringComparison.Ordinal) == true)
        {
            properties.AddChild(new Wp.KeepNext(), throwOnError: true);
        }
    }

    // -- 章节页框 --------------------------------------------------------
    //
    // 标题保留为顶层段落，正文和业务表格共用真实表格外框。

    /// <summary>是否启用章节页框。</summary>
    static bool ChapterFrameEnabled(FormatReader format)
    {
        return format.Bool(format.Section("heading_border"), "enabled", false);
    }

    /// <summary>段落的标题级别；1-6 表示 HeadingN，0 表示不是标题。</summary>
    static int HeadingLevelOf(OpenXmlElement element)
    {
        if (element is not Wp.Paragraph paragraph) return 0;
        var styleId = paragraph.ParagraphProperties?.ParagraphStyleId?.Val?.Value ?? "";
        if (!styleId.StartsWith("Heading", StringComparison.Ordinal)) return 0;
        return int.TryParse(styleId.AsSpan(7), out var level) && level >= 1 && level <= 6 ? level : 0;
    }

    /// <summary>
    /// 去掉正文首个段落的分页属性。
    /// 样张直接以一级标题开头，正式导出前面还有标题块；不去掉的话预览会凭空多出一页空白，
    /// 让人以为模板设置有问题。整本导出的商务章节可能从模版样式继承段前分页，因此显式写入不分页。
    /// </summary>
    static void RemoveLeadingPageBreak(Wp.Body content)
    {
        var first = content.ChildElements.FirstOrDefault(item => item is not Wp.SectionProperties);
        if (first is Wp.Paragraph paragraph)
        {
            (paragraph.ParagraphProperties ??= new Wp.ParagraphProperties()).PageBreakBefore = new Wp.PageBreakBefore { Val = false };
        }
    }

    // -- 顶层标题与平面正文表格 --------------------------------------------

    /// <summary>页框竖线与文字之间的留白（twips）。</summary>
    const int ChapterFramePaddingTwips = 115;

    /// <summary>左右边线与文字的距离（磅）。加上 0.75 磅线宽正好等于上面的留白，竖线落在文字栏边缘。</summary>
    const uint ChapterFrameBorderSpacePt = 5;

    /// <summary>横线与文字的距离（磅）。</summary>
    const uint ChapterFrameLineSpacePt = 1;

    /// <summary>标题保留在正文顶层；标题、分节或样式范围之间的内容共用一张平面表格。</summary>
    static void ApplyChapterFrames(Wp.Body content, FormatReader format, HashSet<Wp.Paragraph> tableCaptions)
    {
        var border = format.Section("heading_border");
        var color = Color(format.Text(border, "border_color", "#cfd8ee"), "CFD8EE");
        var includeHeadings = format.Bool(border, "include_headings", true);
        var headingTopBorderSpacePt = (uint)Math.Max(0, Math.Round(format.Number(border, "heading_top_border_space_pt", ChapterFrameLineSpacePt)));
        var headingBottomBorderSpacePt = (uint)Math.Max(0, Math.Round(format.Number(border, "heading_bottom_border_space_pt", ChapterFrameLineSpacePt)));
        var headingBottomBorderEnabled = format.Bool(border, "heading_bottom_border_enabled", false);
        var pending = new List<OpenXmlElement>();

        // 每次调用只处理当前样式范围，不能跨 ai-only 范围拼接正文表格。
        void FlushContent()
        {
            if (pending.Count == 0) return;
            // 正文段落和业务表的行直接移入页框表格（不克隆），书签随原元素走；原表的行移完后由结构层删掉空表。
            // 移动后原位置不再留有内容，不需要再清理：pending 里的段落此时已在页框单元格中，再删就会把页框清空。
            var previous = pending[0].PreviousSibling();
            var parent = pending[0].Parent!;
            var frame = CreateChapterBodyTable(pending, format, color, tableCaptions);
            if (previous is not null) previous.InsertAfterSelf(frame);
            else parent.PrependChild(frame);
            pending.Clear();
        }

        foreach (var element in content.ChildElements.ToList())
        {
            var level = HeadingLevelOf(element);
            if (level > 0)
            {
                FlushContent();
                var paragraph = (Wp.Paragraph)element;
                ApplyChapterFrameParagraph(
                    paragraph,
                    color,
                    Color(format.ArrayText(border, "level_cell_colors", level - 1, "#ffffff"), "FFFFFF"),
                    topLine: true,
                    bottomLine: headingBottomBorderEnabled,
                    topLineSpacePt: headingTopBorderSpacePt,
                    bottomLineSpacePt: headingBottomBorderSpacePt);
                if (!includeHeadings) WordStructure.RemoveChildren<Wp.ParagraphBorders>(paragraph.ParagraphProperties!);
            }
            else if (element is Wp.Paragraph { ParagraphProperties.SectionProperties: not null }
                || element is not (Wp.Paragraph or Wp.Table)) FlushContent();
            else pending.Add(element);
        }
        FlushContent();
    }

    /// <summary>
    /// 按业务表列边界的并集建网格，正文每段一通栏行，业务表直接展开为同级行。
    /// 表宽取栏宽 100%，Word 里改页边距后与标题段落边框一起移动；网格仍按导出时的栏宽计算，
    /// 只作为各列比例，Word 按新栏宽等比缩放。
    /// </summary>
    static Wp.Table CreateChapterBodyTable(IReadOnlyList<OpenXmlElement> content, FormatReader format, string color, HashSet<Wp.Paragraph> captions)
    {
        var width = ContentWidthTwips(format);
        var boundaries = new SortedSet<int> { 0, width };
        var tableBoundaries = new Dictionary<Wp.Table, int[]>();
        for (var index = 0; index < content.Count; index += 1)
        {
            if (content[index] is not Wp.Table table) continue;
            ApplyChapterFrameTableBorders(table, color, format, index > 0 && content[index - 1] is Wp.Paragraph caption && captions.Contains(caption));
            var positions = new List<int> { 0 };
            foreach (var column in table.GetFirstChild<Wp.TableGrid>()!.Elements<Wp.GridColumn>())
            {
                positions.Add(positions[^1] + int.Parse(column.Width!.Value!, CultureInfo.InvariantCulture));
            }
            tableBoundaries.Add(table, positions.ToArray());
            boundaries.UnionWith(positions);
        }

        var grid = boundaries.ToArray();
        var result = new Wp.Table(new Wp.TableProperties(
            new Wp.TableWidth { Type = Wp.TableWidthUnitValues.Pct, Width = "5000" },
            new Wp.TableJustification { Val = Wp.TableRowAlignmentValues.Center },
            new Wp.TableBorders(
                CreateTableBorder<Wp.TopBorder>(color, 6), CreateTableBorder<Wp.LeftBorder>(color, 6),
                CreateTableBorder<Wp.BottomBorder>(color, 6), CreateTableBorder<Wp.RightBorder>(color, 6),
                CreateTableBorder<Wp.InsideHorizontalBorder>(color, 0), CreateTableBorder<Wp.InsideVerticalBorder>(color, 0)),
            new Wp.TableLayout { Type = Wp.TableLayoutValues.Fixed }));
        result.AppendChild(new Wp.TableGrid(grid.Zip(grid.Skip(1), (start, end) =>
            new Wp.GridColumn { Width = (end - start).ToString(CultureInfo.InvariantCulture) })));
        foreach (var element in content)
        {
            if (element is Wp.Paragraph paragraph)
                result.AppendChild(CreateChapterBodyRow(paragraph, grid.Length - 1, width, color, captions.Contains(paragraph)));
            else if (element is Wp.Table table)
                AppendChapterTableRows(result, table, tableBoundaries[table], grid, color);
        }

        // 正文框独立收口，标题关闭边框时也不依赖相邻段落补画上下边线。
        foreach (var cell in result.Elements<Wp.TableRow>().First().Elements<Wp.TableCell>())
            WordStructure.SetSingleChild(cell.TableCellProperties!.GetFirstChild<Wp.TableCellBorders>()!, CreateTableBorder<Wp.TopBorder>(color, 6));
        foreach (var cell in result.Elements<Wp.TableRow>().Last().Elements<Wp.TableCell>())
            WordStructure.SetSingleChild(cell.TableCellProperties!.GetFirstChild<Wp.TableCellBorders>()!, CreateTableBorder<Wp.BottomBorder>(color, 6));
        return result;
    }

    /// <summary>正文留白改由单元格承担，保留首行缩进、列表编号、图片与原有同页关联。</summary>
    static Wp.TableRow CreateChapterBodyRow(Wp.Paragraph source, int columns, int width, string color, bool caption)
    {
        var paragraph = WordStructure.Detach(source);
        var properties = EnsureParagraphProperties(paragraph);
        WordStructure.RemoveChildren<Wp.ParagraphBorders>(properties);
        if (caption) properties.GetFirstChild<Wp.SpacingBetweenLines>()!.After = "0";
        var cellProperties = new Wp.TableCellProperties(
            new Wp.TableCellWidth
            {
                Type = Wp.TableWidthUnitValues.Dxa,
                Width = width.ToString(CultureInfo.InvariantCulture),
            },
            new Wp.GridSpan { Val = columns },
            new Wp.TableCellBorders(
                CreateTableBorder<Wp.TopBorder>(color, caption ? 6U : 0U), CreateTableBorder<Wp.LeftBorder>(color, 6),
                CreateTableBorder<Wp.BottomBorder>(color, caption ? 6U : 0U), CreateTableBorder<Wp.RightBorder>(color, 6)),
            new Wp.TableCellMargin(
                new Wp.TopMargin { Width = "0", Type = Wp.TableWidthUnitValues.Dxa },
                new Wp.LeftMargin { Width = ChapterFramePaddingTwips.ToString(CultureInfo.InvariantCulture), Type = Wp.TableWidthUnitValues.Dxa },
                new Wp.BottomMargin { Width = "0", Type = Wp.TableWidthUnitValues.Dxa },
                new Wp.RightMargin { Width = ChapterFramePaddingTwips.ToString(CultureInfo.InvariantCulture), Type = Wp.TableWidthUnitValues.Dxa }));
        return new Wp.TableRow(new Wp.TableCell(cellProperties, paragraph));
    }

    /// <summary>把原业务表摊平到共同网格，合并信息保留，表级边框与留白下沉到单元格。</summary>
    static void AppendChapterTableRows(Wp.Table target, Wp.Table source, int[] sourceGrid, int[] grid, string color)
    {
        var tableProperties = source.GetFirstChild<Wp.TableProperties>()!;
        var tableBorders = tableProperties.GetFirstChild<Wp.TableBorders>()!;
        var tableMargins = tableProperties.GetFirstChild<Wp.TableCellMarginDefault>()!;
        var rows = source.Elements<Wp.TableRow>().ToList();
        for (var rowIndex = 0; rowIndex < rows.Count; rowIndex += 1)
        {
            var row = WordStructure.Detach(rows[rowIndex]);
            // 取消跨页重复表头，保留表头行不可拆分；正文行仍可跨页。
            if (row.TableRowProperties is { } headerRowProperties) WordStructure.RemoveChildren<Wp.TableHeader>(headerRowProperties);
            var column = 0;
            foreach (var cell in row.Elements<Wp.TableCell>())
            {
                var properties = cell.TableCellProperties ?? cell.PrependChild(new Wp.TableCellProperties());
                var span = Math.Max(1, properties.GridSpan?.Val?.Value ?? 1);
                var endColumn = Math.Min(sourceGrid.Length - 1, column + span);
                WordStructure.SetSingleChild(properties, new Wp.GridSpan { Val = Array.BinarySearch(grid, sourceGrid[endColumn]) - Array.BinarySearch(grid, sourceGrid[column]) });
                WordStructure.SetSingleChild(properties, new Wp.TableCellWidth
                {
                    Type = Wp.TableWidthUnitValues.Dxa,
                    Width = Math.Max(1, sourceGrid[endColumn] - sourceGrid[column]).ToString(CultureInfo.InvariantCulture),
                });
                var borders = properties.GetFirstChild<Wp.TableCellBorders>() ?? AddChild(properties, new Wp.TableCellBorders());
                WordStructure.SetSingleChild(borders, CopyChapterCellBorder<Wp.TopBorder>(borders.GetFirstChild<Wp.TopBorder>() ?? (rowIndex == 0 ? tableBorders.GetFirstChild<Wp.TopBorder>() : (Wp.BorderType?)tableBorders.GetFirstChild<Wp.InsideHorizontalBorder>())));
                WordStructure.SetSingleChild(borders, column == 0 ? CreateTableBorder<Wp.LeftBorder>(color, 6) : CopyChapterCellBorder<Wp.LeftBorder>(borders.GetFirstChild<Wp.LeftBorder>() ?? (Wp.BorderType?)tableBorders.GetFirstChild<Wp.InsideVerticalBorder>()));
                WordStructure.SetSingleChild(borders, CopyChapterCellBorder<Wp.BottomBorder>(borders.GetFirstChild<Wp.BottomBorder>() ?? (rowIndex == rows.Count - 1 ? tableBorders.GetFirstChild<Wp.BottomBorder>() : (Wp.BorderType?)tableBorders.GetFirstChild<Wp.InsideHorizontalBorder>())));
                WordStructure.SetSingleChild(borders, endColumn == sourceGrid.Length - 1 ? CreateTableBorder<Wp.RightBorder>(color, 6) : CopyChapterCellBorder<Wp.RightBorder>(borders.GetFirstChild<Wp.RightBorder>() ?? (Wp.BorderType?)tableBorders.GetFirstChild<Wp.InsideVerticalBorder>()));
                var margins = properties.GetFirstChild<Wp.TableCellMargin>() ?? AddChild(properties, new Wp.TableCellMargin());
                SetMissingChapterMargin(margins, new Wp.TopMargin(), tableMargins.GetFirstChild<Wp.TopMargin>()!);
                SetMissingChapterMargin(margins, new Wp.LeftMargin(), tableMargins.GetFirstChild<Wp.TableCellLeftMargin>()!);
                SetMissingChapterMargin(margins, new Wp.BottomMargin(), tableMargins.GetFirstChild<Wp.BottomMargin>()!);
                SetMissingChapterMargin(margins, new Wp.RightMargin(), tableMargins.GetFirstChild<Wp.TableCellRightMargin>()!);
                column = endColumn;
            }
            target.AppendChild(row);
        }
    }

    /// <summary>内部横纵线转成对应单元格边线，保留颜色、线型与粗细。</summary>
    static T CopyChapterCellBorder<T>(Wp.BorderType? source) where T : Wp.BorderType, new()
    {
        var result = new T();
        if (source is null) result.Val = Wp.BorderValues.Nil;
        else result.SetAttributes(source.GetAttributes());
        return result;
    }

    /// <summary>仅补充原来继承自业务表的留白，不覆盖单元格自身设置。</summary>
    static void SetMissingChapterMargin<T>(Wp.TableCellMargin margins, T margin, OpenXmlElement source) where T : OpenXmlElement
    {
        if (margins.GetFirstChild<T>() is not null) return;
        margin.SetAttributes(source.GetAttributes());
        margins.AddChild(margin, throwOnError: true);
    }

    /// <summary>保留独立标题段落的边框、底纹和左右留白。</summary>
    static void ApplyChapterFrameParagraph(
        Wp.Paragraph paragraph,
        string color,
        string? fill,
        bool topLine,
        bool bottomLine,
        uint topLineSpacePt,
        uint bottomLineSpacePt)
    {
        var properties = EnsureParagraphProperties(paragraph);
        WordStructure.SetSingleChild(properties, CreateChapterFrameBorders(color, topLine, bottomLine, topLineSpacePt, bottomLineSpacePt));
        if (bottomLine && fill is null) properties.GetFirstChild<Wp.SpacingBetweenLines>()!.After = "0";

        if (fill is null) WordStructure.RemoveChildren<Wp.Shading>(properties);
        else WordStructure.SetSingleChild(properties, new Wp.Shading { Val = Wp.ShadingPatternValues.Clear, Fill = fill });

        var indentation = properties.GetFirstChild<Wp.Indentation>();
        if (indentation is null)
        {
            indentation = new Wp.Indentation();
            properties.AddChild(indentation, throwOnError: true);
        }

        // 首行缩进已经写进 w:ind，只叠加左右留白；编号段落保留编号定义的左缩进。
        if (properties.GetFirstChild<Wp.NumberingProperties>() is null)
        {
            indentation.Left = AddTwips(indentation.Left, ChapterFramePaddingTwips);
        }

        indentation.Right = AddTwips(indentation.Right, ChapterFramePaddingTwips);
    }

    /// <summary>页框边框；子元素顺序按 OOXML schema 的 top / left / bottom / right。</summary>
    static Wp.ParagraphBorders CreateChapterFrameBorders(string color, bool topLine, bool bottomLine = false, uint topLineSpacePt = ChapterFrameLineSpacePt, uint bottomLineSpacePt = ChapterFrameLineSpacePt)
    {
        var borders = new Wp.ParagraphBorders();
        if (topLine) borders.AppendChild(CreateFrameBorder<Wp.TopBorder>(color, topLineSpacePt));
        borders.AppendChild(CreateFrameBorder<Wp.LeftBorder>(color, ChapterFrameBorderSpacePt));
        if (bottomLine) borders.AppendChild(CreateFrameBorder<Wp.BottomBorder>(color, bottomLineSpacePt));
        borders.AppendChild(CreateFrameBorder<Wp.RightBorder>(color, ChapterFrameBorderSpacePt));
        return borders;
    }

    static string AddTwips(StringValue? value, int delta)
    {
        var current = int.TryParse(value?.Value, NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsed)
            ? parsed
            : 0;
        return (current + delta).ToString(CultureInfo.InvariantCulture);
    }

    static T CreateFrameBorder<T>(string color, uint spacePt) where T : Wp.BorderType, new()
    {
        return new T
        {
            Val = Wp.BorderValues.Single,
            Color = color,
            Size = 6,
            Space = spacePt,
        };
    }

    /// <summary>正文栏的可用宽度；双栏时是单栏宽度。</summary>
    static int ContentWidthTwips(FormatReader format)
    {
        var page = format.Section("page");
        var paper = PaperSizes.TryGetValue(format.Text(page, "paper_size", "a4"), out var found)
            ? found
            : PaperSizes["a4"];
        var landscape = format.Text(page, "orientation", "portrait") == "landscape";
        var width = MmToTwips(landscape ? paper.Height : paper.Width);
        var text = width
            - CmToTwips(format.Number(page, "margin_left_cm", 2))
            - CmToTwips(format.Number(page, "margin_right_cm", 2));
        // 分栏的判断和 BuildSectionProperties 一致：只有横向才真的分栏，栏间距固定 720。
        if (landscape && format.Bool(page, "two_column", false)) text = (text - 720) / 2;
        return Math.Max(1, text);
    }

    /// <summary>
    /// 页框内的业务表格强制满栏宽并接管左右竖线；表题已有下边线时不重复画表格顶边。
    /// </summary>
    static void ApplyChapterFrameTableBorders(Wp.Table table, string color, FormatReader format, bool captioned)
    {
        var properties = table.GetFirstChild<Wp.TableProperties>() ?? table.PrependChild(new Wp.TableProperties());
        var width = ContentWidthTwips(format);
        WordStructure.SetSingleChild(properties, new Wp.TableWidth
        {
            Type = Wp.TableWidthUnitValues.Dxa,
            Width = width.ToString(CultureInfo.InvariantCulture),
        });
        WordStructure.SetSingleChild(properties, new Wp.TableLayout { Type = Wp.TableLayoutValues.Fixed });

        // 与满宽业务表一致：均分逻辑列，余量补在末列。
        var columnCount = Math.Max(1, GetTableLogicalColumnCount(table));
        var columnWidths = BuildUniformColumnWidths(width, columnCount);
        var grid = new Wp.TableGrid(columnWidths.Select(colWidth =>
            new Wp.GridColumn { Width = colWidth.ToString(CultureInfo.InvariantCulture) }));
        WordStructure.SetSingleChild(table, grid);
        // 列宽由新网格统一，先去掉转换器的旧首选宽度，合并入页框表时再按共同网格写入精确 dxa。
        foreach (var cell in table.Elements<Wp.TableRow>().SelectMany(row => row.Elements<Wp.TableCell>()))
        {
            if (cell.TableCellProperties is { } cellProperties) WordStructure.RemoveChildren<Wp.TableCellWidth>(cellProperties);
        }

        var borders = properties.GetFirstChild<Wp.TableBorders>();
        if (borders is null)
        {
            borders = new Wp.TableBorders();
            properties.AddChild(borders, throwOnError: true);
        }

        WordStructure.SetSingleChild(borders, CreateTableBorder<Wp.LeftBorder>(color, 6));
        WordStructure.SetSingleChild(borders, CreateTableBorder<Wp.RightBorder>(color, 6));
        // 表题下边线已经承担表格上沿，避免两条横线叠在一起。
        if (captioned) WordStructure.SetSingleChild(borders, CreateTableBorder<Wp.TopBorder>(color, 0));
    }

    /// <summary>双栏文档用连续分节把一级标题单独置于通栏。</summary>
    static void ApplyTwoColumnHeadingSections(
        MainDocumentPart mainPart,
        Wp.Body content,
        FormatReader format)
    {
        var page = format.Section("page");
        if (format.Text(page, "orientation", "portrait") != "landscape"
            || !format.Bool(page, "two_column", false)) return;
        var finalSection = mainPart.Document.Body?.Elements<Wp.SectionProperties>().LastOrDefault();
        if (finalSection is null) return;

        var headings = content.Elements<Wp.Paragraph>()
            .Where(item => item.ParagraphProperties?.ParagraphStyleId?.Val?.Value == "Heading1")
            .ToList();
        var startPropertiesAvailable = true;
        foreach (var heading in headings)
        {
            var hasPriorContent = content.ChildElements
                .TakeWhile(item => !ReferenceEquals(item, heading))
                .Any(item => item is Wp.Table || !string.IsNullOrWhiteSpace(item.InnerText));
            if (hasPriorContent)
            {
                heading.InsertBeforeSelf(new Wp.Paragraph(
                    new Wp.ParagraphProperties(CreateContinuousSection(
                        finalSection,
                        columnCount: 2,
                        includeDocumentStart: startPropertiesAvailable))));
                startPropertiesAvailable = false;
            }

            var properties = EnsureParagraphProperties(heading);
            WordStructure.RemoveChildren<Wp.SectionProperties>(properties);
            properties.AppendChild(CreateContinuousSection(
                finalSection,
                columnCount: 1,
                includeDocumentStart: startPropertiesAvailable));
            startPropertiesAvailable = false;
        }

        if (headings.Count == 0) return;
        // 一级标题之后的双栏正文仍属于连续分节，默认 nextPage 会将最后一章正文推到下一页。
        WordStructure.SetSingleChild(finalSection, new Wp.SectionType { Val = Wp.SectionMarkValues.Continuous });
        WordStructure.RemoveChildren<Wp.TitlePage>(finalSection);
        WordStructure.RemoveChildren<Wp.PageNumberType>(finalSection);
    }

    /// <summary>复制页面和页眉页脚，仅替换连续分节的栏数。</summary>
    static Wp.SectionProperties CreateContinuousSection(
        Wp.SectionProperties source,
        int columnCount,
        bool includeDocumentStart)
    {
        var section = (Wp.SectionProperties)source.CloneNode(true);
        WordStructure.RemoveChildren<Wp.SectionType>(section);
        WordStructure.RemoveChildren<Wp.Columns>(section);
        if (!includeDocumentStart)
        {
            WordStructure.RemoveChildren<Wp.TitlePage>(section);
            WordStructure.RemoveChildren<Wp.PageNumberType>(section);
        }

        var pageSize = section.GetFirstChild<Wp.PageSize>();
        InsertBefore(section, new Wp.SectionType { Val = Wp.SectionMarkValues.Continuous }, pageSize);
        var titlePage = section.GetFirstChild<Wp.TitlePage>();
        InsertBefore(section, new Wp.Columns { ColumnCount = (short)columnCount, Space = "720" }, titlePage);
        return section;
    }

    static Wp.ParagraphBorders CreateParagraphBorders(
        string color,
        bool topOnly,
        bool sidesOnly,
        uint size = 6)
    {
        var borders = new Wp.ParagraphBorders();
        if (topOnly)
        {
            borders.AppendChild(new Wp.TopBorder { Val = Wp.BorderValues.Single, Color = color, Size = size, Space = 1U });
            return borders;
        }
        if (sidesOnly)
        {
            borders.Append(
                new Wp.LeftBorder { Val = Wp.BorderValues.Single, Color = color, Size = size, Space = 2U },
                new Wp.RightBorder { Val = Wp.BorderValues.Single, Color = color, Size = size, Space = 2U });
            return borders;
        }
        borders.Append(
            new Wp.TopBorder { Val = Wp.BorderValues.Single, Color = color, Size = size, Space = 1U },
            new Wp.LeftBorder { Val = Wp.BorderValues.Single, Color = color, Size = size, Space = 2U },
            new Wp.BottomBorder { Val = Wp.BorderValues.Single, Color = color, Size = size, Space = 1U },
            new Wp.RightBorder { Val = Wp.BorderValues.Single, Color = color, Size = size, Space = 2U });
        return borders;
    }

    static void InsertBefore<T>(OpenXmlCompositeElement parent, T child, OpenXmlElement? anchor)
        where T : OpenXmlElement
    {
        if (anchor is null) parent.AppendChild(child);
        else parent.InsertBefore(child, anchor);
    }

    static T CreateTableBorder<T>(string color, uint size) where T : Wp.BorderType, new()
    {
        return new T
        {
            Val = size == 0 ? Wp.BorderValues.Nil : Wp.BorderValues.Single,
            Color = color,
            Size = size,
        };
    }

    static T AddChild<T>(OpenXmlCompositeElement parent, T child) where T : OpenXmlElement
    {
        parent.AddChild(child, throwOnError: true);
        return child;
    }

    static Wp.JustificationValues Alignment(string value)
    {
        return value switch
        {
            "居中对齐" => Wp.JustificationValues.Center,
            "右对齐" => Wp.JustificationValues.Right,
            "两端对齐" => Wp.JustificationValues.Both,
            _ => Wp.JustificationValues.Left,
        };
    }

    static string Color(string value, string fallback)
    {
        var normalized = (value ?? "").Trim().TrimStart('#');
        return normalized.Length == 6 && normalized.All(Uri.IsHexDigit)
            ? normalized.ToUpperInvariant()
            : fallback;
    }

    static int FontHalfPoints(string size)
    {
        return Math.Max(1, (int)Math.Round((ChineseFontSizes.TryGetValue(size, out var points) ? points : 12) * 2));
    }

    static int CharsToTwips(double chars, int halfPoints)
    {
        return Math.Max(0, (int)Math.Round(chars * Math.Max(1, halfPoints) * 10));
    }

    static int CmToTwips(double value) => Math.Max(0, (int)Math.Round(value * 567));

    /// <summary>不钳制符号的 cm→twips。装饰上的文字要贴到页边，缩进必须能取负值。</summary>
    static int CmToTwipsSigned(double value) => (int)Math.Round(value * 567);

    static long CmToEmu(double value) => (long)Math.Round(value * 360000);

    /// <summary>纸张尺寸，单位 cm，已按横纵向交换。</summary>
    static (double Width, double Height) ResolvePaperSize(FormatReader format)
    {
        var page = format.Section("page");
        var paper = PaperSizes.TryGetValue(format.Text(page, "paper_size", "a4"), out var found)
            ? found
            : PaperSizes["a4"];
        var landscape = format.Text(page, "orientation", "portrait") == "landscape";
        return landscape
            ? (paper.Height / 10.0, paper.Width / 10.0)
            : (paper.Width / 10.0, paper.Height / 10.0);
    }
    static int MmToTwips(double value) => Math.Max(1, (int)Math.Round(value * 56.7));

    /// <summary>
    /// 商务章节标题的整本编号文字（含与标题之间的空格），口径同 PrepareHtml 的 outlineOnly：按导出模板的标题编号格式，模板未设置该级标题时用原编号。
    /// 统一用导出模板的格式，与 AI 章节标题一致；没有编号（前置页）时为空。
    /// </summary>
    static string OutlineNumberText(string? outlineNumber, FormatReader format, int level)
    {
        if (string.IsNullOrWhiteSpace(outlineNumber)) return "";
        var heading = format.Heading(Math.Clamp(level, 1, 6));
        var number = heading.ValueKind == JsonValueKind.Undefined
            ? outlineNumber
            : FormatHeadingNumber(outlineNumber.Split('.').Select(int.Parse).ToArray(), heading);
        return number.Length > 0 && NeedsSpace(number) ? $"{number} " : number;
    }

    /// <summary>按模板占位符将标题层级计数格式化为显示编号。</summary>
    static string FormatHeadingNumber(IReadOnlyList<int> rawParts, JsonElement heading)
    {
        var parts = rawParts.Where(item => item > 0).ToArray();
        if (parts.Length == 0) return "";
        var format = FormatReader.GetText(heading, "numbering_format", "custom");
        if (format == "outline-decimal") return string.Join('.', parts);
        if (format != "custom") return "";

        var last = parts[^1];
        var result = FormatReader.GetText(heading, "numbering_template", "");
        for (var level = 1; level <= 6; level += 1)
        {
            var tail = level <= parts.Length ? string.Join('.', parts[(level - 1)..]) : "";
            result = result.Replace($"{{tail{level}}}", tail, StringComparison.Ordinal);
        }
        var genericTail = parts.Length >= 3 ? string.Join('.', parts[2..]) : last.ToString(CultureInfo.InvariantCulture);
        return result
            .Replace("{zh}", NumberToChinese(last), StringComparison.Ordinal)
            .Replace("{num}", last.ToString(CultureInfo.InvariantCulture), StringComparison.Ordinal)
            .Replace("{tail}", genericTail, StringComparison.Ordinal)
            .Replace("{full}", string.Join('.', parts), StringComparison.Ordinal)
            .Replace("{circled}", NumberToCircled(last), StringComparison.Ordinal)
            .Replace("{alpha}", NumberToAlpha(last, false), StringComparison.Ordinal)
            .Replace("{ALPHA}", NumberToAlpha(last, true), StringComparison.Ordinal)
            .Replace("{roman}", NumberToRoman(last, false), StringComparison.Ordinal)
            .Replace("{ROMAN}", NumberToRoman(last, true), StringComparison.Ordinal)
            .Trim();
    }

    static bool NeedsSpace(string value)
    {
        return value.Length > 0 && !"、，。；：）)】]》〉".Contains(value[^1]);
    }

    static string NumberToChinese(int value)
    {
        string[] digits = ["", "一", "二", "三", "四", "五", "六", "七", "八", "九"];
        value = Math.Clamp(value, 1, 9999);
        if (value < 10) return digits[value];
        if (value < 20) return $"十{(value == 10 ? "" : digits[value - 10])}";
        if (value < 100) return $"{digits[value / 10]}十{digits[value % 10]}";
        if (value < 1000)
        {
            var rest = value % 100;
            return $"{digits[value / 100]}百{(rest == 0 ? "" : rest < 10 ? $"零{digits[rest]}" : NumberToChinese(rest))}";
        }
        var remainder = value % 1000;
        return $"{digits[value / 1000]}千{(remainder == 0 ? "" : remainder < 100 ? $"零{NumberToChinese(remainder)}" : NumberToChinese(remainder))}";
    }

    static string NumberToCircled(int value)
    {
        string[] values = ["①", "②", "③", "④", "⑤", "⑥", "⑦", "⑧", "⑨", "⑩", "⑪", "⑫", "⑬", "⑭", "⑮", "⑯", "⑰", "⑱", "⑲", "⑳"];
        return value is >= 1 and <= 20 ? values[value - 1] : value.ToString(CultureInfo.InvariantCulture);
    }

    static string NumberToAlpha(int value, bool upper)
    {
        var number = Math.Max(1, value);
        var result = "";
        while (number > 0)
        {
            number -= 1;
            result = (char)('a' + number % 26) + result;
            number /= 26;
        }
        return upper ? result.ToUpperInvariant() : result;
    }

    static string NumberToRoman(int value, bool upper)
    {
        (int Value, string Text)[] pairs =
        [
            (1000, "m"), (900, "cm"), (500, "d"), (400, "cd"),
            (100, "c"), (90, "xc"), (50, "l"), (40, "xl"),
            (10, "x"), (9, "ix"), (5, "v"), (4, "iv"), (1, "i"),
        ];
        var number = Math.Clamp(value, 1, 3999);
        var result = "";
        foreach (var pair in pairs)
        {
            while (number >= pair.Value)
            {
                result += pair.Text;
                number -= pair.Value;
            }
        }
        return upper ? result.ToUpperInvariant() : result;
    }

    sealed record PreparedHtml(IDocument Document, IReadOnlyList<TableSpec> Tables);
    sealed record TableSpec(IReadOnlyList<TableRowSpec> Rows);
    sealed record TableRowSpec(bool IsHeaderRow, IReadOnlyList<CellRole> Cells);
    enum CellRole { Header, FirstColumn, Body }

    /// <summary>轻量读取前端 export_format，缺项时使用当前默认模板值。</summary>
    sealed class FormatReader
    {
        public FormatReader(JsonElement root)
        {
            Root = root.Clone();
        }

        public JsonElement Root { get; }

        public JsonElement Section(string name) => Child(Root, name);

        public JsonElement Heading(int level)
        {
            if (!Root.TryGetProperty("headings", out var headings)
                || headings.ValueKind != JsonValueKind.Array
                || level < 1
                || level > headings.GetArrayLength())
            {
                return default;
            }
            return headings[level - 1];
        }

        public JsonElement Child(JsonElement parent, string name)
        {
            return parent.ValueKind == JsonValueKind.Object && parent.TryGetProperty(name, out var value)
                ? value
                : default;
        }

        public string Text(JsonElement parent, string name, string fallback) => GetText(parent, name, fallback);

        public static string GetText(JsonElement parent, string name, string fallback)
        {
            return parent.ValueKind == JsonValueKind.Object
                && parent.TryGetProperty(name, out var value)
                && value.ValueKind == JsonValueKind.String
                    ? value.GetString() ?? fallback
                    : fallback;
        }

        public double Number(JsonElement parent, string name, double fallback)
        {
            return parent.ValueKind == JsonValueKind.Object
                && parent.TryGetProperty(name, out var value)
                && value.ValueKind == JsonValueKind.Number
                && value.TryGetDouble(out var number)
                    ? number
                    : fallback;
        }

        public int Integer(JsonElement parent, string name, int fallback)
        {
            return parent.ValueKind == JsonValueKind.Object
                && parent.TryGetProperty(name, out var value)
                && value.ValueKind == JsonValueKind.Number
                && value.TryGetInt32(out var number)
                    ? number
                    : fallback;
        }

        public bool Bool(JsonElement parent, string name, bool fallback)
        {
            if (parent.ValueKind != JsonValueKind.Object || !parent.TryGetProperty(name, out var value)) return fallback;
            return value.ValueKind switch
            {
                JsonValueKind.True => true,
                JsonValueKind.False => false,
                _ => fallback,
            };
        }

        public string ArrayText(JsonElement parent, string name, int index, string fallback)
        {
            if (parent.ValueKind != JsonValueKind.Object
                || !parent.TryGetProperty(name, out var values)
                || values.ValueKind != JsonValueKind.Array
                || index < 0
                || index >= values.GetArrayLength()
                || values[index].ValueKind != JsonValueKind.String)
            {
                return fallback;
            }
            return values[index].GetString() ?? fallback;
        }
    }
}
