using System.Globalization;
using System.Text.RegularExpressions;
using DocumentFormat.OpenXml;
using DocumentFormat.OpenXml.Packaging;
using Yibiao.OpenXmlHelper.Ooxml;
using A = DocumentFormat.OpenXml.Drawing;
using Wp = DocumentFormat.OpenXml.Wordprocessing;

namespace Yibiao.OpenXmlHelper.Jobs;

/// <summary>整本导出并入的已填商务模版：模版路径与字段清单中各章节的顶层块范围。</summary>
sealed record BusinessTemplateSource(string Path, IReadOnlyList<TemplateChapterRange> Chapters);

/// <summary>整本导出原样并入的外部单文件 Word 章节：目录节点 ID 与文件路径。</summary>
sealed record ExternalChapterSource(string Id, string Path);

/// <summary>
/// 把已填写商务模版的章节按原样并入整本导出文档。
/// 模版样式以新 ID 复制进来，不映射到导出文档的同名样式，表单的字体、行距和表格保持模版原样；
/// 字段内容控件只保留内容，签章与未填占位由回填阶段决定。
/// 例外是分页和标题段：附在小节后的商务生成模板、生成模板之后的章节、开启一级标题另起页时的一级章节，章首加段前分页；
/// 章节标题段（大纲标题）按导出模板对应级别的标题样式排版，不改缩进和段落样式。
/// </summary>
sealed class BusinessTemplateMerger : IDisposable
{
    const string StyleIdPrefix = "YbTpl";
    const string StyleNamePrefix = "商务模版 ";
    // 格式自检书签按已有书签数量编号；模版书签整体偏移，避免与之重号。
    const int BookmarkIdOffset = 1_000_000;
    // 与一级目录标题核对一致：标题可能与“附件N”分两段，只看章节开头的几段。
    const int TitleCheckParagraphCount = 3;
    const int TitleMatchScore = 60;

    static readonly string[] FirstLineIndentAttributes = ["firstLine", "hanging", "firstLineChars", "hangingChars"];

    readonly WordprocessingDocument _source;
    readonly MainDocumentPart _sourcePart;
    readonly MainDocumentPart _destPart;
    readonly List<OpenXmlElement> _blocks;
    readonly Dictionary<string, TemplateChapterRange> _chapters;
    readonly Wp.SectionProperties? _section;
    readonly A.FontScheme? _fontScheme;
    readonly string _eastAsiaScript;
    readonly CrossDocumentImportContext _context;
    readonly string _styleNamePrefix;
    readonly int _bookmarkIdOffset;
    readonly bool _preserveInternalSections;
    readonly string? _defaultParagraphStyle;
    readonly string? _defaultTableStyle;
    readonly List<string> _fieldIds = [];
    readonly HashSet<string> _fieldIdSet = new(StringComparer.Ordinal);
    readonly List<string> _warnings = [];

    BusinessTemplateMerger(
        WordprocessingDocument source,
        BusinessTemplateSource template,
        MainDocumentPart destPart,
        string styleIdPrefix = StyleIdPrefix,
        string styleNamePrefix = StyleNamePrefix,
        int bookmarkIdOffset = BookmarkIdOffset,
        bool preserveInternalSections = false)
    {
        _source = source;
        _sourcePart = source.MainDocumentPart ?? throw new InvalidOperationException("商务模版缺少正文部件");
        _destPart = destPart;
        _styleNamePrefix = styleNamePrefix;
        _bookmarkIdOffset = bookmarkIdOffset;
        _preserveInternalSections = preserveInternalSections;
        var body = _sourcePart.Document?.Body ?? throw new InvalidOperationException("商务模版正文为空");
        _blocks = body.ChildElements.Where(item => item is not Wp.SectionProperties).ToList();
        _section = body.Elements<Wp.SectionProperties>().LastOrDefault();
        _chapters = template.Chapters
            .Where(item => !string.IsNullOrWhiteSpace(item.Id))
            .GroupBy(item => item.Id!, StringComparer.Ordinal)
            .ToDictionary(group => group.Key, group => group.First(), StringComparer.Ordinal);
        _fontScheme = _sourcePart.ThemePart?.Theme?.ThemeElements?.FontScheme;
        _eastAsiaScript = EastAsiaScript(_sourcePart.DocumentSettingsPart?.Settings?.GetFirstChild<Wp.ThemeFontLanguages>()?.EastAsia?.Value);

        var sourceStyles = _sourcePart.StyleDefinitionsPart?.Styles?.Elements<Wp.Style>().ToList() ?? [];
        var styleIds = new Dictionary<string, string?>(StringComparer.Ordinal);
        foreach (var style in sourceStyles)
        {
            var id = style.StyleId?.Value;
            if (!string.IsNullOrWhiteSpace(id)) styleIds[id] = styleIdPrefix + id;
        }
        _context = new CrossDocumentImportContext(styleIds);
        _defaultParagraphStyle = DefaultStyleId(sourceStyles, Wp.StyleValues.Paragraph);
        _defaultTableStyle = DefaultStyleId(sourceStyles, Wp.StyleValues.Table);
        ImportStyles(sourceStyles);
    }

    /// <summary>只读打开模版并把全部样式复制进导出文档；整次导出共用一份编号与关系迁移记录。</summary>
    public static BusinessTemplateMerger Open(BusinessTemplateSource template, MainDocumentPart destPart)
    {
        var source = WordprocessingDocument.Open(template.Path, false);
        try
        {
            return new BusinessTemplateMerger(source, template, destPart);
        }
        catch
        {
            source.Dispose();
            throw;
        }
    }

    /// <summary>只读打开外部单文件 Word 文档（如用户上传的已标价工程量清单 docx）并以隔离样式前缀导入导出文档。</summary>
    public static BusinessTemplateMerger OpenExternal(ExternalChapterSource external, int index, MainDocumentPart destPart)
    {
        var source = WordprocessingDocument.Open(external.Path, false);
        try
        {
            var body = source.MainDocumentPart?.Document?.Body ?? throw new InvalidOperationException("外部 Word 文档缺少正文部件");
            var blockCount = body.ChildElements.Count(item => item is not Wp.SectionProperties);
            var range = new TemplateChapterRange
            {
                Id = external.Id,
                StartBlock = 0,
                EndBlock = blockCount,
            };
            return new BusinessTemplateMerger(
                source,
                new BusinessTemplateSource(external.Path, [range]),
                destPart,
                styleIdPrefix: $"YbExt{index + 1}_",
                styleNamePrefix: $"外部章节{index + 1} ",
                bookmarkIdOffset: 2_000_000 + index * 100_000,
                preserveInternalSections: true);
        }
        catch
        {
            source.Dispose();
            throw;
        }
    }

    /// <summary>已并入章节中出现的字段 ID，按文档顺序去重。</summary>
    public IReadOnlyList<string> FieldIds => _fieldIds;

    /// <summary>并入时去掉的、无法迁移的内容说明。</summary>
    public IReadOnlyList<string> Warnings => _warnings;

    /// <summary>
    /// 复制一章的正文块。章节紧跟分节符或父目录标题时去掉开头的分页，避免空白页和孤立标题页；
    /// startOnNewPage（附在叶子后的商务生成模板、生成模板之后的章节、开启一级标题另起页时的一级章节）时章首统一成段前分页。
    /// 与目录标题匹配的段落写入大纲级别，供导航窗格和 Word 自动目录使用；withTitle 为 false（作为只有标题章节正文的商务生成模板）时全部写正文级别。
    /// trimTrailingBlank（后面紧接商务生成模板）时去掉章末的空段和末段末尾的分页，生成内容紧接或另起一页由其自身决定。
    /// 被页码引用的小节在标题段加起点锚点、在本章末段加终点锚点（anchors 为空时不加）。
    /// 先去掉 Agent 选定的格式文字，标题段和锚点都按去掉后的内容确定；numberText 为整本统一的章节编号，空时不加；
    /// styleTitle 由整本导出按导出模板的标题样式排版标题段（含编号），为空时标题段保持模版原样。
    /// </summary>
    public IReadOnlyList<OpenXmlElement> ImportChapter(
        string chapterId,
        string title,
        int level,
        bool stripLeadingPageBreak,
        bool startOnNewPage,
        out bool hadTrailingPageBreak,
        PageAnchorRequest? anchors = null,
        string numberText = "",
        Action<Wp.Paragraph>? styleTitle = null,
        bool withTitle = true,
        bool trimTrailingBlank = true,
        bool removeHeadingNumbers = false,
        bool autoInsertTitleIfUnmatched = false,
        Func<Wp.SectionProperties, Wp.SectionProperties>? buildInternalSection = null)
    {
        if (!_chapters.TryGetValue(chapterId, out var chapter))
        {
            throw new InvalidOperationException($"商务模版中没有“{title}”对应的章节，请重新生成目录");
        }
        if (chapter.StartBlock < 0 || chapter.EndBlock > _blocks.Count || (!autoInsertTitleIfUnmatched && chapter.StartBlock >= chapter.EndBlock) || chapter.StartBlock > chapter.EndBlock)
        {
            throw new InvalidOperationException("商务模版与字段清单不一致，请重新生成目录");
        }

        var container = new Wp.Body(_blocks
            .Skip(chapter.StartBlock)
            .Take(chapter.EndBlock - chapter.StartBlock)
            .Select(block => block.CloneNode(true)));
        RemoveFormatText(container, removeHeadingNumbers);
        TemplateRepeats.RemoveIdle(container);
        bool? effectiveHeading = chapter.Heading;
        if (withTitle && autoInsertTitleIfUnmatched)
        {
            var hasMatchedTitle = container.Elements<Wp.Paragraph>()
                .Where(paragraph => WordWorkspace.Normalize(paragraph.InnerText ?? "").Length > 0)
                .Take(TitleCheckParagraphCount)
                .Select((paragraph, index) => ExtractChaptersAction.ScoreTitle(title, WordWorkspace.CreateBlock(paragraph, "", "", index)))
                .Any(score => score >= TitleMatchScore);
            effectiveHeading = hasMatchedTitle ? null : false;
        }
        var heading = TakeHeading(container, effectiveHeading, title, allowInsert: withTitle);
        UnwrapFieldControls(container);
        RemoveUnsupported(container, title, keepTopParagraphSections: _preserveInternalSections && buildInternalSection is not null);
        ResolveThemeFonts(container);
        ApplyDefaultStyles(container);
        CrossDocumentImport.NormalizeStyleReferences(container, _context.StyleIds);
        CrossDocumentImport.RemapNumbering(container, _sourcePart, _destPart, _context);
        CrossDocumentImport.RemapRelationships(container, _sourcePart, _destPart, _context.RelationshipIds);
        if (_preserveInternalSections && buildInternalSection is not null)
        {
            foreach (var paragraph in container.Elements<Wp.Paragraph>())
            {
                if (paragraph.ParagraphProperties?.SectionProperties is { } origSect)
                {
                    paragraph.ParagraphProperties.SectionProperties = buildInternalSection(origSect);
                }
            }
        }
        OffsetBookmarks(container);
        if (stripLeadingPageBreak || startOnNewPage) StripLeadingPageBreak(container);
        if (startOnNewPage) StartOnNewPage(container);
        hadTrailingPageBreak = trimTrailingBlank && TrimTrailingBlank(container);
        if (!_preserveInternalSections) NormalizeBusinessParagraphFlow(container);
        var titleParagraph = MarkOutlineLevel(container, title, level, withTitle ? heading : null, withTitle);
        PrependNumber(titleParagraph, numberText);
        if (titleParagraph is not null) styleTitle?.Invoke(titleParagraph);

        var blocks = container.ChildElements.ToList();
        if (anchors is not null)
        {
            PageReferenceBuilder.ApplyChapterAnchors(
                blocks,
                titleParagraph,
                anchors.StartNodeIds,
                anchors.EndNodeIds,
                anchors.NextId);
        }
        foreach (var block in blocks) WordStructure.Detach(block);
        return blocks;
    }

    /// <summary>判断分节的纸张方向是否为横向：优先看显式 orient，其次比较宽高。</summary>
    public static bool IsLandscape(Wp.SectionProperties? section)
    {
        var size = section?.GetFirstChild<Wp.PageSize>();
        if (size is null) return false;
        if (size.Orient?.Value == Wp.PageOrientationValues.Landscape) return true;
        return size.Width?.Value is uint width && size.Height?.Value is uint height && width > height;
    }

    /// <summary>返回源文档末尾分节是否为横向。</summary>
    public bool IsDocumentLandscape() => IsLandscape(_section);

    /// <summary>返回指定商务章节的原始纸张方向是否为横向；章节未记录方向时沿用底稿末尾分节方向。</summary>
    public bool IsChapterLandscape(string chapterId)
    {
        if (_chapters.TryGetValue(chapterId, out var chapter) && !string.IsNullOrWhiteSpace(chapter.Orientation))
        {
            return string.Equals(chapter.Orientation, "landscape", StringComparison.OrdinalIgnoreCase);
        }
        return IsLandscape(_section);
    }

    /// <summary>
    /// 商务模版节沿用导出模板的纸张大小、页边距与页眉页脚，方向由外层按章节原始方向决定；仅移除分栏并保留原模版字符/行网格。
    /// </summary>
    public void ApplyBusinessLayoutSettings(Wp.SectionProperties section)
    {
        WordStructure.RemoveChildren<Wp.Columns>(section);
        WordStructure.RemoveChildren<Wp.DocGrid>(section);
        if (_section?.GetFirstChild<Wp.DocGrid>() is { } grid) section.AddChild(grid.CloneNode(true), true);
    }

    /// <summary>
    /// 外部独立 Word 章节保留自身的纸张、方向、页边距和字符网格，不分栏。
    /// 有页眉页脚装饰时，上下边距取两者较大值、页眉页脚距离沿用装饰布局，避免与装饰重叠。
    /// </summary>
    public void ApplyPageSettings(Wp.SectionProperties section, bool keepChromeMargins) =>
        ApplySectionPageSettings(section, _section, keepChromeMargins, copySectionType: false);

    /// <summary>将源分节的纸张尺寸、方向、页边距、文档网格（及可选分节类型）迁移到干净宿主分节属性上。</summary>
    public static void ApplySectionPageSettings(
        Wp.SectionProperties section,
        Wp.SectionProperties? sourceSection,
        bool keepChromeMargins,
        bool copySectionType = false)
    {
        WordStructure.RemoveChildren<Wp.Columns>(section);
        if (sourceSection is null) return;
        if (copySectionType)
        {
            var mark = sourceSection.GetFirstChild<Wp.SectionType>()?.Val?.Value ?? Wp.SectionMarkValues.NextPage;
            WordStructure.SetSingleChild(section, new Wp.SectionType { Val = mark });
        }
        if (sourceSection.GetFirstChild<Wp.PageSize>() is { } size)
        {
            WordStructure.RemoveChildren<Wp.PageSize>(section);
            section.AddChild(size.CloneNode(true), true);
        }
        if (sourceSection.GetFirstChild<Wp.PageMargin>() is { } margin)
        {
            var copy = (Wp.PageMargin)margin.CloneNode(true);
            if (keepChromeMargins && section.GetFirstChild<Wp.PageMargin>() is { } current)
            {
                copy.Top = Math.Max(copy.Top?.Value ?? 0, current.Top?.Value ?? 0);
                copy.Bottom = Math.Max(copy.Bottom?.Value ?? 0, current.Bottom?.Value ?? 0);
                if (current.Header is not null) copy.Header = current.Header.Value;
                if (current.Footer is not null) copy.Footer = current.Footer.Value;
            }
            WordStructure.RemoveChildren<Wp.PageMargin>(section);
            section.AddChild(copy, true);
        }
        WordStructure.RemoveChildren<Wp.DocGrid>(section);
        if (sourceSection.GetFirstChild<Wp.DocGrid>() is { } grid) section.AddChild(grid.CloneNode(true), true);
    }

    public void Dispose() => _source.Dispose();

    void ImportStyles(IReadOnlyList<Wp.Style> sourceStyles)
    {
        var destStyles = _destPart.StyleDefinitionsPart?.Styles ?? throw new InvalidOperationException("导出文档缺少样式部件");
        var defaults = _sourcePart.StyleDefinitionsPart?.Styles?.DocDefaults;
        var runDefaults = defaults?.RunPropertiesDefault?.RunPropertiesBaseStyle?.CloneNode(true);
        var paragraphDefaults = defaults?.ParagraphPropertiesDefault?.ParagraphPropertiesBaseStyle?.CloneNode(true);
        if (runDefaults is not null) ResolveThemeFonts(runDefaults);

        foreach (var style in sourceStyles)
        {
            var id = style.StyleId?.Value;
            if (string.IsNullOrWhiteSpace(id)) continue;
            var copy = (Wp.Style)style.CloneNode(true);
            copy.StyleId = _context.StyleIds[id];
            copy.Default = null;
            copy.StyleName = new Wp.StyleName { Val = _styleNamePrefix + (style.StyleName?.Val?.Value ?? id) };
            // 复制来的样式不进快速样式库，避免导出文档的样式列表被模版样式挤满。
            copy.PrimaryStyle = null;
            RemapStyleLink(copy.BasedOn, value => copy.BasedOn!.Val = value, () => copy.BasedOn = null);
            RemapStyleLink(copy.NextParagraphStyle, value => copy.NextParagraphStyle!.Val = value, () => copy.NextParagraphStyle = null);
            RemapStyleLink(copy.LinkedStyle, value => copy.LinkedStyle!.Val = value, () => copy.LinkedStyle = null);
            CrossDocumentImport.NormalizeStyleReferences(copy, _context.StyleIds);
            CrossDocumentImport.RemapNumbering(copy, _sourcePart, _destPart, _context);
            ResolveThemeFonts(copy);
            // docDefaults 只并进根段落样式；字符样式叠加在段落样式之上，并入会盖掉段落样式的属性。
            if (copy.BasedOn is null && copy.Type?.Value == Wp.StyleValues.Paragraph)
            {
                if (runDefaults is not null) MergeProperties(copy.StyleRunProperties ??= new Wp.StyleRunProperties(), runDefaults);
                if (paragraphDefaults is not null) MergeProperties(copy.StyleParagraphProperties ??= new Wp.StyleParagraphProperties(), paragraphDefaults);
            }
            destStyles.AppendChild(copy);
        }
        destStyles.Save();
    }

    void RemapStyleLink(Wp.String253Type? link, Action<string> apply, Action remove)
    {
        if (link is null) return;
        CrossDocumentImport.ApplyStyleMap(link.Val?.Value, _context.StyleIds, apply, remove);
    }

    /// <summary>样式缺少的属性取 docDefaults；两边都有的字体、语言、间距和缩进按属性逐个补齐。</summary>
    static void MergeProperties(OpenXmlCompositeElement target, OpenXmlElement defaults)
    {
        foreach (var child in defaults.ChildElements)
        {
            var existing = target.ChildElements.FirstOrDefault(item => item.GetType() == child.GetType());
            if (existing is null)
            {
                target.AddChild(child.CloneNode(true), false);
                continue;
            }
            if (child is not (Wp.RunFonts or Wp.Languages or Wp.SpacingBetweenLines or Wp.Indentation)) continue;
            var skipFirstLine = child is Wp.Indentation
                && existing.GetAttributes().Any(attribute => FirstLineIndentAttributes.Contains(attribute.LocalName));
            foreach (var attribute in child.GetAttributes())
            {
                if (skipFirstLine && FirstLineIndentAttributes.Contains(attribute.LocalName)) continue;
                if (existing.GetAttributes().Any(item => item.LocalName == attribute.LocalName && item.NamespaceUri == attribute.NamespaceUri)) continue;
                existing.SetAttribute(attribute);
            }
        }
    }

    /// <summary>字段内容控件只保留内容，并记录字段 ID；其他来源的内容控件保持原样。</summary>
    void UnwrapFieldControls(Wp.Body container)
    {
        // 倒序先处理内层控件，外层去壳时内容已是普通元素。
        var controls = container.Descendants<Wp.SdtElement>().ToList();
        controls.Reverse();
        var fieldIds = new List<string>();
        foreach (var control in controls)
        {
            var tag = control.SdtProperties?.GetFirstChild<Wp.Tag>()?.Val?.Value;
            if (tag is null || !tag.StartsWith(TemplateFieldSdtWriter.TagPrefix, StringComparison.Ordinal)) continue;
            fieldIds.Add(tag[TemplateFieldSdtWriter.TagPrefix.Length..]);
            WordStructure.Unwrap(control);
        }
        fieldIds.Reverse();
        foreach (var id in fieldIds)
        {
            if (_fieldIdSet.Add(id)) _fieldIds.Add(id);
        }
    }

    /// <summary>批注不随模版导出；脚注尾注暂不迁移，去掉引用并提示。商务模版分节由导出统一安排；外部独立 Word 文档保留顶层段落分节供关系重映射后替换为宿主分节底座。</summary>
    void RemoveUnsupported(Wp.Body container, string title, bool keepTopParagraphSections)
    {
        WordStructure.RemoveAllComments(container);
        var notes = container.Descendants().Where(item => item is Wp.FootnoteReference or Wp.EndnoteReference).ToList();
        WordStructure.RemoveRange(notes);
        if (notes.Count > 0) _warnings.Add($"商务模版“{title}”中的 {notes.Count} 处脚注或尾注未导出，请在 Word 中补充");
        if (!keepTopParagraphSections)
        {
            WordStructure.RemoveRange(container.Descendants<Wp.SectionProperties>().ToList());
            return;
        }
        var keptOriginals = new HashSet<Wp.SectionProperties>();
        foreach (var paragraph in container.Elements<Wp.Paragraph>())
        {
            if (paragraph.ParagraphProperties?.SectionProperties is { } origSect)
            {
                WordStructure.RemoveChildren<Wp.HeaderReference>(origSect);
                WordStructure.RemoveChildren<Wp.FooterReference>(origSect);
                WordStructure.RemoveChildren<Wp.PrinterSettingsReference>(origSect);
                keptOriginals.Add(origSect);
            }
        }
        var straySections = container.Descendants<Wp.SectionProperties>().Where(s => !keptOriginals.Contains(s)).ToList();
        WordStructure.RemoveRange(straySections);
    }

    /// <summary>主题字体换成模版主题中的具体字体，导出文档没有模版的主题部件。</summary>
    void ResolveThemeFonts(OpenXmlElement root)
    {
        if (_fontScheme is null) return;
        foreach (var fonts in root.Descendants<Wp.RunFonts>())
        {
            if (ThemeFont(fonts.AsciiTheme?.InnerText) is { Length: > 0 } ascii)
            {
                fonts.Ascii = ascii;
                fonts.AsciiTheme = null;
            }
            if (ThemeFont(fonts.HighAnsiTheme?.InnerText) is { Length: > 0 } highAnsi)
            {
                fonts.HighAnsi = highAnsi;
                fonts.HighAnsiTheme = null;
            }
            if (ThemeFont(fonts.EastAsiaTheme?.InnerText) is { Length: > 0 } eastAsia)
            {
                fonts.EastAsia = eastAsia;
                fonts.EastAsiaTheme = null;
            }
            if (ThemeFont(fonts.ComplexScriptTheme?.InnerText) is { Length: > 0 } complexScript)
            {
                fonts.ComplexScript = complexScript;
                fonts.ComplexScriptTheme = null;
            }
        }
    }

    string? ThemeFont(string? value)
    {
        if (_fontScheme is null || string.IsNullOrEmpty(value)) return null;
        A.FontCollectionType? fonts = value.StartsWith("major", StringComparison.Ordinal) ? _fontScheme.MajorFont : _fontScheme.MinorFont;
        if (fonts is null) return null;
        if (value.EndsWith("EastAsia", StringComparison.Ordinal))
        {
            var eastAsian = fonts.EastAsianFont?.Typeface?.Value;
            return string.IsNullOrEmpty(eastAsian)
                ? fonts.Elements<A.SupplementalFont>().FirstOrDefault(item => item.Script?.Value == _eastAsiaScript)?.Typeface?.Value
                : eastAsian;
        }
        return value.EndsWith("Bidi", StringComparison.Ordinal)
            ? fonts.ComplexScriptFont?.Typeface?.Value
            : fonts.LatinFont?.Typeface?.Value;
    }

    static string EastAsiaScript(string? language)
    {
        var value = (language ?? "").ToLowerInvariant();
        if (value.StartsWith("ja", StringComparison.Ordinal)) return "Jpan";
        if (value.StartsWith("ko", StringComparison.Ordinal)) return "Hang";
        return value is "zh-tw" or "zh-hk" or "zh-mo" ? "Hant" : "Hans";
    }

    /// <summary>未指定或指向不存在样式的段落、表格，在模版中使用默认样式；导出文档里显式写出改名后的默认样式。</summary>
    void ApplyDefaultStyles(Wp.Body container)
    {
        if (_defaultParagraphStyle is not null)
        {
            foreach (var paragraph in container.Descendants<Wp.Paragraph>())
            {
                var styleId = paragraph.ParagraphProperties?.ParagraphStyleId?.Val?.Value;
                if (styleId is not null && _context.StyleIds.ContainsKey(styleId)) continue;
                (paragraph.ParagraphProperties ??= new Wp.ParagraphProperties()).ParagraphStyleId = new Wp.ParagraphStyleId { Val = _defaultParagraphStyle };
            }
        }
        if (_defaultTableStyle is not null)
        {
            foreach (var table in container.Descendants<Wp.Table>())
            {
                var properties = table.GetFirstChild<Wp.TableProperties>() ?? table.PrependChild(new Wp.TableProperties());
                var styleId = properties.TableStyle?.Val?.Value;
                if (styleId is not null && _context.StyleIds.ContainsKey(styleId)) continue;
                properties.TableStyle = new Wp.TableStyle { Val = _defaultTableStyle };
            }
        }
    }

    static string? DefaultStyleId(IEnumerable<Wp.Style> styles, Wp.StyleValues type)
    {
        return styles.FirstOrDefault(style => style.Type?.Value == type && style.Default?.Value == true)?.StyleId?.Value;
    }

    void OffsetBookmarks(Wp.Body container)
    {
        foreach (var start in container.Descendants<Wp.BookmarkStart>())
        {
            if (int.TryParse(start.Id?.Value, out var id)) start.Id = (id + _bookmarkIdOffset).ToString(System.Globalization.CultureInfo.InvariantCulture);
        }
        foreach (var end in container.Descendants<Wp.BookmarkEnd>())
        {
            if (int.TryParse(end.Id?.Value, out var id)) end.Id = (id + _bookmarkIdOffset).ToString(System.Globalization.CultureInfo.InvariantCulture);
        }
    }

    /// <summary>
    /// 去掉章节开头空段落和首个文字段落中、正文之前的分页；只承载分页的空段落一并删除。
    /// 段前分页可能来自段落样式，删除直接属性关不掉，因此显式写入不分页。正文页单章预览同样使用。
    /// </summary>
    internal static void StripLeadingPageBreak(Wp.Body container)
    {
        foreach (var block in container.ChildElements.ToList())
        {
            if (block is not Wp.Paragraph paragraph) return;
            (paragraph.ParagraphProperties ??= new Wp.ParagraphProperties()).PageBreakBefore = new Wp.PageBreakBefore { Val = false };
            var removed = false;
            foreach (var element in paragraph.Descendants().ToList())
            {
                if (element is Wp.Text { Text.Length: > 0 } or Wp.Drawing or Wp.Picture or Wp.EmbeddedObject or Wp.TabChar) break;
                if (element is Wp.Break pageBreak && pageBreak.Type?.Value == Wp.BreakValues.Page)
                {
                    WordStructure.Remove(pageBreak);
                    removed = true;
                }
            }
            if (paragraph.InnerText.Trim().Length > 0 || paragraph.Descendants<Wp.Drawing>().Any()) return;
            if (removed) WordStructure.Remove(paragraph);
        }
    }

    /// <summary>
    /// 章首另起一页：在已去掉开头分页的章首块加段前分页，不与模版自带的分页符叠加；
    /// 章首是表格时在其前插一个不占高度的分页空段，写法同整本目录之后的分页。
    /// </summary>
    internal static void StartOnNewPage(Wp.Body container)
    {
        switch (container.ChildElements.FirstOrDefault(item => item is not Wp.SectionProperties))
        {
            case Wp.Paragraph paragraph:
                (paragraph.ParagraphProperties ??= new Wp.ParagraphProperties()).PageBreakBefore = new Wp.PageBreakBefore();
                break;
            case Wp.Table table:
                table.InsertBeforeSelf(new Wp.Paragraph(new Wp.ParagraphProperties(
                    new Wp.PageBreakBefore(),
                    new Wp.SpacingBetweenLines { Before = "0", After = "0", Line = "20", LineRule = Wp.LineSpacingRuleValues.Exact })));
                break;
        }
    }

    /// <summary>
    /// 去掉章末没有实质文字和图片的空白段落（含只含空格/制表符或只承载分页的空段），段内书签由结构层移到前一段；
    /// 再去掉末段有效内容之后的分页符，并返回被清理的章末区域是否原本带有分页请求，供后续章节统一按段前分页承接。
    /// </summary>
    static bool TrimTrailingBlank(Wp.Body container)
    {
        var hadPageBreak = false;
        while (container.ChildElements.LastOrDefault(item => item is not Wp.SectionProperties) is Wp.Paragraph last
            && last.ParagraphProperties?.SectionProperties is null
            && (container.Elements<Wp.Paragraph>().Skip(1).Any() || container.Elements<Wp.Table>().Any())
            && last.Descendants<Wp.Text>().All(text => string.IsNullOrWhiteSpace(text.Text))
            && !last.Descendants().Any(item => item is Wp.Drawing or Wp.Picture or Wp.EmbeddedObject or Wp.SdtElement or Wp.FieldChar or Wp.SimpleField))
        {
            if ((last.ParagraphProperties?.PageBreakBefore is { } pbb && (pbb.Val is null || pbb.Val.Value))
                || last.Descendants<Wp.Break>().Any(item => item.Type?.Value == Wp.BreakValues.Page))
            {
                hadPageBreak = true;
            }
            // 段内书签由结构层移到上一段末尾。
            WordStructure.Remove(last);
        }
        if (container.ChildElements.LastOrDefault(item => item is not Wp.SectionProperties) is not Wp.Paragraph tail)
        {
            return hadPageBreak;
        }
        var content = tail.Descendants().LastOrDefault(item =>
            (item is Wp.Text text && !string.IsNullOrWhiteSpace(text.Text))
            || item is Wp.Drawing or Wp.Picture or Wp.EmbeddedObject or Wp.FieldChar or Wp.SimpleField);
        foreach (var pageBreak in tail.Descendants<Wp.Break>().Where(item => item.Type?.Value == Wp.BreakValues.Page).ToList())
        {
            if (content is null || content.IsBefore(pageBreak))
            {
                hadPageBreak = true;
                WordStructure.Remove(pageBreak);
            }
        }
        return hadPageBreak;
    }

    /// <summary>章节开头几个非空顶层段落中与目录标题最接近的一段，找不到时取第一个非空段落；抽取表格位置时同样按此确定标题段。</summary>
    internal static Wp.Paragraph? FindTitleParagraph(IEnumerable<Wp.Paragraph> paragraphs, string title)
    {
        var candidates = paragraphs
            .Where(paragraph => WordWorkspace.Normalize(paragraph.InnerText ?? "").Length > 0)
            .Take(TitleCheckParagraphCount)
            .ToList();
        return candidates.Count == 0 ? null : candidates
            .Select((paragraph, index) => (Paragraph: paragraph, Index: index, Score: ExtractChaptersAction.ScoreTitle(title, WordWorkspace.CreateBlock(paragraph, "", "", index))))
            .Where(item => item.Score >= TitleMatchScore)
            .OrderByDescending(item => item.Score)
            .ThenBy(item => item.Index)
            .Select(item => item.Paragraph)
            .FirstOrDefault() ?? candidates[0];
    }

    /// <summary>
    /// 在章节开头几段中找与目录标题最接近的段落写入大纲级别，找不到时用第一个非空段落。
    /// 其余段落（含表格、文本框内）一律写正文文本级别，模版自带的标题样式不进入导航窗格和整本目录。返回标题段。
    /// </summary>
    static Wp.Paragraph? MarkOutlineLevel(Wp.Body container, string title, int level, Wp.Paragraph? heading, bool withTitle = true)
    {
        var target = withTitle ? heading ?? FindTitleParagraph(container.Elements<Wp.Paragraph>(), title) : null;
        foreach (var paragraph in container.Descendants<Wp.Paragraph>())
        {
            (paragraph.ParagraphProperties ??= new Wp.ParagraphProperties()).OutlineLevel = new Wp.OutlineLevel
            {
                Val = ReferenceEquals(paragraph, target) ? Math.Clamp(level, 1, 9) - 1 : 9,
            };
        }
        return target;
    }

    /// <summary>
    /// 模版提取时确定的标题段（见 TemplateHeadings）：有标题书签时取书签所在段并删去书签；allowInsert 为 false（如封面或无标题正文）时只清书签不插入标题；
    /// 记为没有标题段且允许插入时，在章首插入一段目录标题（居中加粗，段落样式随后按模版默认样式补齐；章首只承载分页的空段之后插入，段前分页移到新标题段）。老模版返回 null，按目录标题查找。
    /// </summary>
    static Wp.Paragraph? TakeHeading(Wp.Body container, bool? heading, string title, bool allowInsert = true)
    {
        var starts = container.Descendants<Wp.BookmarkStart>()
            .Where(item => item.Name?.Value?.StartsWith(TemplateHeadings.BookmarkPrefix, StringComparison.Ordinal) == true)
            .ToList();
        var found = starts.Select(start => start.Ancestors<Wp.Paragraph>().FirstOrDefault()).FirstOrDefault(item => item is not null);
        WordStructure.RemoveBookmarks(starts);
        if (!allowInsert) return null;
        if (heading != false) return found is not null && ReferenceEquals(found.Parent, container) ? found : null;

        var paragraph = new Wp.Paragraph(
            new Wp.ParagraphProperties(new Wp.Justification { Val = Wp.JustificationValues.Center }),
            new Wp.Run(new Wp.RunProperties(new Wp.Bold()), new Wp.Text(title) { Space = SpaceProcessingModeValues.Preserve }));
        var anchor = container.ChildElements.FirstOrDefault(item => item is not Wp.Paragraph leading
            || leading.Descendants<Wp.Text>().Any(text => text.Text.Trim().Length > 0)
            || !leading.Descendants<Wp.Break>().Any(item => item.Type?.Value == Wp.BreakValues.Page));
        if (anchor is null) container.AppendChild(paragraph);
        else anchor.InsertBeforeSelf(paragraph);
        if (anchor is Wp.Paragraph next && next.ParagraphProperties?.PageBreakBefore is { } pageBreak && (pageBreak.Val is null || pageBreak.Val.Value))
        {
            WordStructure.Remove(pageBreak);
            paragraph.ParagraphProperties!.PageBreakBefore = new Wp.PageBreakBefore();
        }
        return paragraph;
    }

    // 常见表单尾部通用注释/说明引导前缀（纯结构标识）。
    static readonly Regex NoteLeadPattern = new(
        @"^\s*(注|备注|说明|填报要求|注意事项)\s*[：:]",
        RegexOptions.CultureInvariant | RegexOptions.Compiled);

    /// <summary>
    /// 修正商务模版段落流式排版（纯格式规则，仅作用于章内顶层段落，不改表格单元格）：
    /// 1. 清理顶层右对齐段落上过大的首行/左缩进（按 OOXML 字符缩进优先），避免可用行宽被腰斩导致单字折行；
    /// 2. 将连续 2～6 段短右置落款（含段间 1～2 行盖章留白）绑定为不可拆分块（keepNext + keepLines）；
    /// 3. 将连续 2～6 段且总长不超过 400 字的短注释/说明块绑定为不可拆分块，防止最后几条掉成孤页。
    /// </summary>
    static void NormalizeBusinessParagraphFlow(Wp.Body container)
    {
        foreach (var paragraph in container.Elements<Wp.Paragraph>())
        {
            if (paragraph.ParagraphProperties?.Justification?.Val?.Value != Wp.JustificationValues.Right) continue;
            var indent = paragraph.ParagraphProperties.Indentation;
            if (indent is null) continue;
            if (ExceedsIndent(indent.FirstLine?.Value, indent.FirstLineChars, 1000, 400))
            {
                indent.FirstLine = null;
                indent.FirstLineChars = null;
            }
            if (ExceedsIndent(indent.Left?.Value, indent.LeftChars, 1000, 400))
            {
                indent.Left = null;
                indent.LeftChars = null;
            }
            if (ExceedsIndent(indent.Start?.Value, indent.StartCharacters, 1000, 400))
            {
                indent.Start = null;
                indent.StartCharacters = null;
            }
            if (!indent.HasAttributes) WordStructure.Remove(indent);
        }

        var children = container.ChildElements.ToList();
        for (var i = 0; i < children.Count; i += 1)
        {
            if (children[i] is not Wp.Paragraph first || !IsShortRightParagraph(first, checkPageBreakBefore: false)) continue;
            var run = new List<Wp.Paragraph> { first };
            var nonEmptyCount = 1;
            var lastMatched = i;
            var blanks = new List<Wp.Paragraph>();
            var j = i + 1;
            while (j < children.Count && children[j] is Wp.Paragraph next && !HasExplicitBreak(next, checkPageBreakBefore: true))
            {
                var nextText = WordWorkspace.Normalize(next.InnerText ?? "");
                if (nextText.Length == 0 && !HasVisualMedia(next))
                {
                    if (blanks.Count >= 2) break;
                    blanks.Add(next);
                    j += 1;
                    continue;
                }
                if (!IsShortRightParagraph(next, checkPageBreakBefore: true)) break;
                run.AddRange(blanks);
                blanks.Clear();
                run.Add(next);
                nonEmptyCount += 1;
                lastMatched = j;
                j += 1;
            }
            if (nonEmptyCount is >= 2 and <= 6) ApplyKeepTogether(run);
            i = lastMatched;
        }

        for (var i = 0; i < children.Count; i += 1)
        {
            if (children[i] is not Wp.Paragraph first || HasExplicitBreak(first, checkPageBreakBefore: false)) continue;
            if (first.ParagraphProperties?.Justification?.Val?.Value == Wp.JustificationValues.Center) continue;
            var firstText = WordWorkspace.Normalize(first.InnerText ?? "");
            if (firstText.Length == 0 || !NoteLeadPattern.IsMatch(firstText)) continue;
            var run = new List<Wp.Paragraph> { first };
            var totalChars = firstText.Length;
            var j = i + 1;
            while (j < children.Count && children[j] is Wp.Paragraph next && !HasExplicitBreak(next, checkPageBreakBefore: true))
            {
                if (HasVisualMedia(next)) break;
                var nextText = WordWorkspace.Normalize(next.InnerText ?? "");
                if (nextText.Length == 0) break;
                if (IsRightPositioned(next) || next.ParagraphProperties?.Justification?.Val?.Value == Wp.JustificationValues.Center) break;
                run.Add(next);
                totalChars += nextText.Length;
                j += 1;
            }
            if (run.Count is >= 2 and <= 6 && totalChars <= 400) ApplyKeepTogether(run);
            i = j - 1;
        }
    }

    static int ParseTwips(string? value) =>
        int.TryParse(value, NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsed) ? parsed : 0;

    /// <summary>按 OOXML 优先级判断缩进是否超过阈值：存在字符缩进时以字符缩进为准，否则按 twips 判定。</summary>
    static bool ExceedsIndent(string? twips, Int32Value? chars, int twipsLimit, int charsLimit) =>
        chars?.Value is int charValue ? charValue > charsLimit : ParseTwips(twips) > twipsLimit;

    static bool HasVisualMedia(Wp.Paragraph paragraph) =>
        paragraph.Descendants().Any(item => item is Wp.Drawing or Wp.Picture or Wp.EmbeddedObject);

    static bool HasExplicitBreak(Wp.Paragraph paragraph, bool checkPageBreakBefore)
    {
        if (paragraph.ParagraphProperties?.SectionProperties is not null) return true;
        if (checkPageBreakBefore
            && paragraph.ParagraphProperties?.PageBreakBefore is { } pageBreakBefore
            && (pageBreakBefore.Val is null || pageBreakBefore.Val.Value))
        {
            return true;
        }
        return paragraph.Descendants<Wp.Break>().Any(item => item.Type?.Value == Wp.BreakValues.Page);
    }

    /// <summary>纯排版判断段落是否居右（显式右对齐或靠较大左缩进/首行缩进推至页面右侧）。</summary>
    static bool IsRightPositioned(Wp.Paragraph paragraph)
    {
        var properties = paragraph.ParagraphProperties;
        if (properties is null) return false;
        if (properties.Justification?.Val?.Value == Wp.JustificationValues.Right) return true;
        var indent = properties.Indentation;
        if (indent is null) return false;
        return ExceedsIndent(indent.Left?.Value, indent.LeftChars, 2499, 1199)
            || ExceedsIndent(indent.Start?.Value, indent.StartCharacters, 2499, 1199)
            || ExceedsIndent(indent.FirstLine?.Value, indent.FirstLineChars, 2499, 1199);
    }

    static bool IsShortRightParagraph(Wp.Paragraph paragraph, bool checkPageBreakBefore)
    {
        if (HasExplicitBreak(paragraph, checkPageBreakBefore)) return false;
        if (!IsRightPositioned(paragraph)) return false;
        var text = WordWorkspace.Normalize(paragraph.InnerText ?? "");
        return text.Length is > 0 and <= 80;
    }

    /// <summary>将连续段落绑定在同一页：全部启用段中不分页，除末段外全部启用与下段同页。</summary>
    static void ApplyKeepTogether(IReadOnlyList<Wp.Paragraph> paragraphs)
    {
        for (var i = 0; i < paragraphs.Count; i += 1)
        {
            var properties = paragraphs[i].ParagraphProperties ??= new Wp.ParagraphProperties();
            properties.KeepLines = new Wp.KeepLines();
            if (i < paragraphs.Count - 1) properties.KeepNext = new Wp.KeepNext();
        }
    }

    // 标题开头已有的通用编号：第×章/节/部分/篇、一、、1. / 1、/ 1.1、（一）/（1）。
    static readonly Regex LeadingNumberPattern = new(
        @"^\s*(第[一二三四五六七八九十百零〇两\d]+[章节部分篇]|[一二三四五六七八九十百]+[、.．]|\d+(\.\d+)*[、.．\s]|[（(][一二三四五六七八九十\d]+[）)])",
        RegexOptions.CultureInvariant | RegexOptions.Compiled);

    /// <summary>整本导出给商务章节标题段加上统一的章节编号，沿用标题首个文字的格式；标题已有有效自动编号或开头已有编号时不加。</summary>
    static void PrependNumber(Wp.Paragraph? title, string numberText)
    {
        if (title is null || numberText.Length == 0) return;
        var hasActiveAutoNumber = (title.ParagraphProperties?.NumberingProperties?.NumberingId?.Val?.Value ?? 0) != 0;
        if (hasActiveAutoNumber || LeadingNumberPattern.IsMatch(title.InnerText)) return;
        var source = title.Elements<Wp.Run>().FirstOrDefault(run => run.Elements<Wp.Text>().Any(text => text.Text.Length > 0));
        var run = new Wp.Run();
        if (source?.RunProperties is not null) run.AppendChild((Wp.RunProperties)source.RunProperties.CloneNode(true));
        run.AppendChild(new Wp.Text(numberText) { Space = SpaceProcessingModeValues.Preserve });
        if (source is not null) source.InsertBeforeSelf(run);
        else title.AppendChild(run);
    }

    /// <summary>
    /// 去掉模版提取时 Agent 选定的格式文字（填写说明、格式使用说明）；标题原编号（yibiao:heading-number:）在 removeHeadingNumbers 为 true 时一并去掉，
    /// 为 false 时只解壳保留原文和格式。因此变空的段落一并删除，段前分页移到下一段；删除经结构层，段内书签保留并移到相邻段落，单元格仍以段落结尾。
    /// 整本导出并入章节和正文页单章预览都最先调用。
    /// </summary>
    internal static void RemoveFormatText(Wp.Body container, bool removeHeadingNumbers = false)
    {
        var touched = new List<Wp.Paragraph>();
        var controls = new List<OpenXmlElement>();
        var unwraps = new List<Wp.SdtRun>();
        foreach (var control in container.Descendants<Wp.SdtRun>().ToList())
        {
            var tag = control.SdtProperties?.GetFirstChild<Wp.Tag>()?.Val?.Value ?? "";
            var isFormat = tag.StartsWith(TemplateFieldSdtWriter.FormatTagPrefix, StringComparison.Ordinal);
            var isHeadingNumber = !isFormat && tag.StartsWith(TemplateFieldSdtWriter.HeadingNumberTagPrefix, StringComparison.Ordinal);
            if (!isFormat && !isHeadingNumber) continue;
            if (isHeadingNumber && !removeHeadingNumbers)
            {
                unwraps.Add(control);
                continue;
            }
            if (control.Ancestors<Wp.Paragraph>().FirstOrDefault() is { } owner && !touched.Contains(owner)) touched.Add(owner);
            controls.Add(control);
        }
        WordStructure.RemoveRange(controls);
        foreach (var control in unwraps) WordStructure.Unwrap(control);
        foreach (var paragraph in touched)
        {
            if (paragraph.Parent is null
                || paragraph.ParagraphProperties?.SectionProperties is not null
                || paragraph.Descendants<Wp.Text>().Any(text => text.Text.Trim().Length > 0)
                || paragraph.Descendants().Any(item => item is Wp.Drawing or Wp.Picture or Wp.EmbeddedObject or Wp.Break or Wp.FieldChar or Wp.SdtElement or Wp.TabChar))
            {
                continue;
            }
            var next = paragraph.NextSibling() as Wp.Paragraph;
            var pageBreak = paragraph.ParagraphProperties?.PageBreakBefore is { } value && (value.Val is null || value.Val.Value);
            // 降级为清空（单元格末尾段落）时段落还在，段前分页不转给下一段。
            if (WordStructure.Remove(paragraph) == StructureResult.Removed && next is not null && pageBreak)
            {
                (next.ParagraphProperties ??= new Wp.ParagraphProperties()).PageBreakBefore = new Wp.PageBreakBefore();
            }
        }
    }
}
