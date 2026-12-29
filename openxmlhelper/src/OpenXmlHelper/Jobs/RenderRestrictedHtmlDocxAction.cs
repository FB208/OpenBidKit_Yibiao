using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace Yibiao.OpenXmlHelper.Jobs;

sealed class RenderRestrictedHtmlDocxRequest
{
    public string Action { get; set; } = "";
    public string Html { get; set; } = "";
    public string Output { get; set; } = "preview.docx";

    /// <summary>整本导出按程序标记的样式范围排版，普通小节和样张保持原路径。</summary>
    [JsonPropertyName("whole_document")]
    public bool WholeDocument { get; set; }

    /// <summary>配图所在目录，相对工作区；留空时使用任务目录。</summary>
    [JsonPropertyName("asset_root")]
    public string AssetRoot { get; set; } = "";

    /// <summary>Main 按配图扩展名声明的图片类型，键为 data-yb-asset-ref；仅在文件头无法识别时用于原样嵌入。</summary>
    [JsonPropertyName("asset_types")]
    public Dictionary<string, string>? AssetTypes { get; set; }

    [JsonPropertyName("export_format")]
    public JsonElement ExportFormat { get; set; }

    /// <summary>页眉页脚装饰图与文字层描述，由渲染进程的共享 SVG 生成器产出。</summary>
    [JsonPropertyName("chrome_assets")]
    public JsonElement ChromeAssets { get; set; }

    /// <summary>整本导出横纵混排时的反方向页眉页脚装饰资产（仅 whole_document 时使用）。</summary>
    [JsonPropertyName("alt_chrome_assets")]
    public JsonElement AltChromeAssets { get; set; }

    /// <summary>整本导出并入的商务模版；仅 whole_document 时使用。</summary>
    [JsonPropertyName("business_template")]
    public BusinessTemplateRequest? BusinessTemplate { get; set; }

    /// <summary>整本导出原样并入的外部单文件 Word 章节（如用户上传的已标价工程量清单 docx）；仅 whole_document 时使用。</summary>
    [JsonPropertyName("external_chapters")]
    public List<ExternalChapterRequest>? ExternalChapters { get; set; }

    /// <summary>整本导出有目录时另存只含目录页的小文档，供 Main 复测目录页数。</summary>
    [JsonPropertyName("toc_measure")]
    public bool TocMeasure { get; set; }
}

/// <summary>已填写的商务模版副本，以及字段清单中各章节在模版正文中的顶层块范围。</summary>
sealed class BusinessTemplateRequest
{
    public string Input { get; set; } = "";
    public List<TemplateChapterRange> Chapters { get; set; } = [];
}

/// <summary>整本导出原样并入的外部独立 Word 文档章节。</summary>
sealed class ExternalChapterRequest
{
    public string Id { get; set; } = "";
    public string Input { get; set; } = "";
}

/// <summary>把受限 HTML 按导出模板配置生成一份新的 Word 文档。</summary>
static class RenderRestrictedHtmlDocxAction
{
    public const string Name = "render-restricted-html-docx";
    public const string TocOnlyFileName = "toc-only.docx";

    /// <summary>读取任务参数，在当前任务目录中生成 docx。</summary>
    public static JobResult Execute(string workspace, string jobId)
    {
        try
        {
            var jobDirectory = JobFolder.GetJobDirectory(workspace, jobId);
            var requestPath = Path.Combine(jobDirectory, JobFolder.RequestFileName);
            var request = JsonSerializer.Deserialize<RenderRestrictedHtmlDocxRequest>(
                File.ReadAllText(requestPath, Encoding.UTF8),
                JsonOptions.File);
            if (request is null
                || string.IsNullOrWhiteSpace(request.Html)
                || request.ExportFormat.ValueKind != JsonValueKind.Object)
            {
                return JobResult.Fail("request.json 缺少 html 或 export_format");
            }

            var outputName = string.IsNullOrWhiteSpace(request.Output) ? "preview.docx" : request.Output.Trim();
            if (!string.Equals(outputName, Path.GetFileName(outputName), StringComparison.Ordinal)
                || !string.Equals(Path.GetExtension(outputName), ".docx", StringComparison.OrdinalIgnoreCase))
            {
                return JobResult.Fail("output 必须是当前任务目录内的 docx 文件名");
            }

            // 样张配图在多次预览之间不变，允许调用方指定一份共享目录，省去每次任务复制。
            var assetRoot = string.IsNullOrWhiteSpace(request.AssetRoot)
                ? jobDirectory
                : WordWorkspace.ResolveWorkspacePath(workspace, request.AssetRoot);
            if (!Directory.Exists(assetRoot))
            {
                return JobResult.Fail($"配图目录不存在：{request.AssetRoot}");
            }

            // 页眉页脚装饰图与配图分开存放：装饰随配置变化，配图在多次预览之间不变。
            var chrome = ChromeAssets.From(workspace, request.ChromeAssets);
            var altChrome = request.AltChromeAssets.ValueKind == JsonValueKind.Object
                ? ChromeAssets.From(workspace, request.AltChromeAssets)
                : null;

            var outputPath = Path.Combine(jobDirectory, outputName);
            var businessTemplatePath = request.WholeDocument && request.BusinessTemplate is { } business
                ? WordWorkspace.ResolveWorkspacePath(workspace, business.Input)
                : null;
            if (businessTemplatePath is not null && !File.Exists(businessTemplatePath))
            {
                return JobResult.Fail($"商务模版不存在：{request.BusinessTemplate!.Input}");
            }

            List<ExternalChapterSource>? externalChapters = null;
            if (request.WholeDocument && request.ExternalChapters is { Count: > 0 })
            {
                externalChapters = [];
                foreach (var item in request.ExternalChapters)
                {
                    if (string.IsNullOrWhiteSpace(item.Id) || string.IsNullOrWhiteSpace(item.Input)) continue;
                    var extPath = WordWorkspace.ResolveWorkspacePath(workspace, item.Input);
                    if (!File.Exists(extPath))
                    {
                        return JobResult.Fail($"外部 Word 章节文件不存在：{item.Input}");
                    }
                    externalChapters.Add(new ExternalChapterSource(item.Id.Trim(), extPath));
                }
            }

            var rendered = RestrictedHtmlDocumentRenderer.Render(
                assetRoot,
                outputPath,
                request.Html,
                request.ExportFormat,
                chrome,
                request.WholeDocument,
                request.AssetTypes,
                businessTemplatePath is null ? null : new BusinessTemplateSource(businessTemplatePath, request.BusinessTemplate!.Chapters),
                externalChapters,
                altChrome);
            var result = JobResult.Success(Name, outputName, rendered.BlockCount);
            result.ParagraphRoles = rendered.ParagraphRoles;
            result.ImageWarnings = rendered.ImageWarnings;
            if (request.WholeDocument) result.PendingMarkCount = rendered.PendingMarkCount;
            if (businessTemplatePath is not null)
            {
                result.BusinessFieldIds = rendered.BusinessFieldIds;
                result.BusinessWarnings = rendered.BusinessWarnings;
            }
            if (rendered.PageRefs is { } pageRefs)
            {
                result.PageRefs = new PageRefJobResult { Count = pageRefs.Count, MissingCount = pageRefs.MissingCount, Anchors = pageRefs.Anchors };
            }
            if (rendered.Toc is { } toc)
            {
                result.Toc = new TocJobResult { Entries = toc.Entries, StartBlock = toc.StartBlock, EndBlock = toc.EndBlock };
                if (request.TocMeasure)
                {
                    TableOfContentsBuilder.WriteTocOnly(outputPath, Path.Combine(jobDirectory, TocOnlyFileName), toc.StartBlock, toc.EndBlock);
                    result.Toc.TocOnly = TocOnlyFileName;
                }
            }
            return result;
        }
        catch (Exception exception)
        {
            return JobResult.Fail(exception.Message);
        }
    }
}
