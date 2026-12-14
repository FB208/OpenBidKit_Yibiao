using DocumentFormat.OpenXml;
using DocumentFormat.OpenXml.Validation;
using Wp = DocumentFormat.OpenXml.Wordprocessing;

namespace Yibiao.OpenXmlHelper.Ooxml;

/// <summary>
/// 面向外来不规范 Word 原件的通用容错工具：
/// 1. 克隆或修改原件有序属性容器（w:rPr / w:pPr 等）时按 OOXML Schema 顺序重排子元素，避免乱序原件导致 SDK 插入失败或校验误杀；
/// 2. 校验本动作写入元素时剔除操作前原件已存在的同类错误签名，只拦截程序新引入的结构错误。
/// </summary>
static class OriginSafeValidation
{
    /// <summary>按 Schema 顺序克隆 RunProperties，不改样式取值，SDK 不认识的扩展元素原样保留。</summary>
    public static Wp.RunProperties CloneRunProperties(Wp.RunProperties source) => CloneOrdered(source);

    /// <summary>按 Schema 顺序克隆 ParagraphProperties（含内部段落标记 rPr），不改样式取值。</summary>
    public static Wp.ParagraphProperties CloneParagraphProperties(Wp.ParagraphProperties source) => CloneOrdered(source);

    /// <summary>原地把有序属性容器的子元素按 Schema 顺序重排，用于 AddChild 遇到乱序原件时恢复有序。</summary>
    public static void ReorderChildren(OpenXmlCompositeElement container)
    {
        var copies = container.ChildElements.Select(CloneChild).ToList();
        if (copies.Count <= 1) return;
        WordStructure.RemoveRange(container.ChildElements.ToList());
        foreach (var child in copies)
        {
            if (!container.AddChild(child, throwOnError: false))
            {
                container.AppendChild(child);
            }
        }
    }

    /// <summary>采集修改前文档正文已存在的 Open XML 校验错误签名，供写入后过滤原件既有问题。</summary>
    public static HashSet<string> CaptureBaseline(OpenXmlElement root)
    {
        var validator = new OpenXmlValidator(FileFormatVersions.Microsoft365) { MaxNumberOfErrors = 0 };
        var keys = new HashSet<string>(StringComparer.Ordinal);
        foreach (var error in validator.Validate(root))
        {
            keys.Add(ErrorSignature(error));
        }
        return keys;
    }

    /// <summary>校验新写入且仍在文档中的元素，只返回原件基线中不存在的新增错误描述。</summary>
    public static List<string> ValidateNewErrors(
        IEnumerable<OpenXmlElement> writtenElements,
        HashSet<string> baseline,
        int maxErrors = 10)
    {
        var validator = new OpenXmlValidator(FileFormatVersions.Microsoft365);
        return writtenElements
            .Where(item => item.Ancestors<Wp.Document>().Any())
            .SelectMany(item => validator.Validate(item))
            .Where(error => !baseline.Contains(ErrorSignature(error)))
            .Select(error => error.Description ?? error.Id ?? "未知 Open XML 错误")
            .Take(maxErrors)
            .ToList();
    }

    static T CloneOrdered<T>(T source) where T : OpenXmlCompositeElement, new()
    {
        var result = new T();
        foreach (var attribute in source.GetAttributes())
        {
            result.SetAttribute(attribute);
        }
        foreach (var child in source.ChildElements)
        {
            var copy = CloneChild(child);
            if (!result.AddChild(copy, throwOnError: false))
            {
                result.AppendChild(copy);
            }
        }
        return result;
    }

    static OpenXmlElement CloneChild(OpenXmlElement child) => child switch
    {
        Wp.RunProperties runProps => CloneOrdered(runProps),
        Wp.ParagraphMarkRunProperties markProps => CloneOrdered(markProps),
        Wp.ParagraphProperties paraProps => CloneOrdered(paraProps),
        _ => child.CloneNode(true),
    };

    static string ErrorSignature(ValidationErrorInfo error) =>
        $"{error.Id}|{error.Node?.LocalName}|{error.Description}";
}
