const fs = require('node:fs');
const path = require('node:path');
const cheerio = require('cheerio');
const { countPendingUnits, renderBusinessTemplateForExport } = require('./contentTools/openxmlBusinessTemplateTool.cjs');
const { collectPageRefNodeIds, collectReferencedNodeIds } = require('./rulePageTables.cjs');
const { collectOutlineExportEntries, formatPendingMark, getPendingContentModeMessage } = require('./exportService.cjs');
const { findHtmlStructureIssues } = require('../utils/htmlStructure.cjs');
const { fillTableOfContents } = require('./technicalPlanToc.cjs');
const { captureExportFailure } = require('./bidDocumentExportFailure.cjs');
const { collectActiveBidTemplateChapterIds, isEffectiveHtmlBodyLeaf } = require('./technicalPlanOutline.cjs');

/** 转义程序插入的项目名、目录标题和占位提示。 */
function escapeHtml(text) {
  return String(text || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** 读取 AI 小节正文；图片未就绪时仍返回原始 HTML，供导出前检查源码。 */
function readAiSection(workspaceDir, file) {
  if (!workspaceDir) return { reason: '正文未生成', detail: `正文 Agent 工作区不存在，无法读取 ${file}` };
  let body;
  try {
    body = fs.readFileSync(path.join(workspaceDir, file), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return { reason: '正文未生成', detail: `正文文件不存在：${file}` };
    throw error;
  }
  if (!body.trim()) return { body, reason: '正文未生成', detail: `正文文件为空：${file}` };
  const $ = cheerio.load(body, null, false);
  for (const img of $('img').toArray()) {
    const reference = $(img).attr('data-yb-asset-ref');
    if (!reference) return { body, reason: '有图片未生成完成', detail: '图片缺少 data-yb-asset-ref' };
    try {
      fs.accessSync(path.join(workspaceDir, reference));
    } catch (error) {
      if (error.code === 'ENOENT') return { body, reason: '有图片未生成完成', detail: `图片文件不存在：${reference}` };
      throw error;
    }
  }
  return { body, $ };
}

/** AI 叶子的正文文件按稳定 ID 命名。 */
function aiSectionFile(item) {
  return `正文/${encodeURIComponent(item.id)}.html`;
}

/**
 * 整本导出读取当前产物，检查和转换错误交给独立投标文件调整任务。
 * 非 AI 叶子按节点 ID 并入商务模版中对应的章节，章节按模版原样导出；没有对应章节时保留占位提示。
 * 目录生成小节不并入模版，每次导出在该处生成 Word 目录并按测量页码回填。
 */
function createTechnicalPlanExport({ app, technicalPlanStore, templateStore, agentService, openXmlHelperService, credentialLibraryService, startAdjustment, beginExport }) {
  return {
    beginExport,
    /**
     * 保存对话框与转换使用同一次点击时的目录和模板。
     * 模板设置页的导出测试传入正在编辑的模板配置，替代项目“长嘛样”已选模板。
     */
    prepare({ exportFormat } = {}) {
      const state = technicalPlanStore.loadTechnicalPlan();
      if (!state.outlineData?.outline?.length) throw new Error('没有可导出的目录内容');
      const template = exportFormat ? null : templateStore.getTemplate(state.exportTemplateId);
      if (!exportFormat && !template) throw new Error('请先到“长嘛样”选择有效的导出模板');
      const contentBodyDir = technicalPlanStore.getContentBodyDir();
      const boqSource = technicalPlanStore.getPricedBoqSourceInfo?.();
      const externalBoqDocxInput = boqSource?.sourceKind === 'docx' && fs.existsSync(boqSource.absoluteSourcePath)
        ? boqSource.relativeSourcePath
        : null;
      return {
        project_name: state.outlineData.project_name,
        outline: state.outlineData.outline,
        export_format: exportFormat || template.config,
        export_template_scope: state.exportTemplateScope,
        unify_heading_numbering: state.unifyHeadingNumbering,
        workspaceDir: fs.existsSync(contentBodyDir) ? contentBodyDir : undefined,
        externalBoqDocxInput,
      };
    },

    /** 导出前逐节检查原始 HTML，汇总结构问题及稳定文件定位。 */
    inspect(snapshot) {
      const issues = [];
      const activeBusinessIds = new Set(
        technicalPlanStore.hasBidTemplate()
          ? collectActiveBidTemplateChapterIds(technicalPlanStore.readBidTemplateChapterMetadata(), snapshot.outline)
          : [],
      );
      for (const { item } of collectOutlineExportEntries(snapshot.outline, snapshot.export_template_scope === 'ai-only', 1, '', activeBusinessIds)) {
        if (item.children?.length || !isEffectiveHtmlBodyLeaf(item, activeBusinessIds)) continue;
        if (item.content_mode === 'priced-boq' && snapshot.externalBoqDocxInput) continue;
        const file = aiSectionFile(item);
        const section = readAiSection(snapshot.workspaceDir, file);
        if (section.body === undefined) continue;
        const problems = findHtmlStructureIssues(section.body, { checkSourceCompleteness: true });
        if (problems.length) issues.push({ id: item.id, section: [item.number, item.title].filter(Boolean).join(' '), file, problems });
      }
      return issues;
    },

    /**
     * 预检和真实转换错误共用独立调整入口。已启用 AI 调整时直接开始修复；
     * 未启用时只保留失败现场并返回 failureId，由页面确认启用后再修复。
     */
    repair(error, snapshot, issues) {
      const failureId = captureExportFailure(app, snapshot, error, { phase: issues ? 'inspect' : 'build', issues });
      if (!technicalPlanStore.isDocumentAdjustmentEnabled()) return { failureId };
      // 调整暂不能启动时，原导出错误和原因一起交给用户。
      try {
        startAdjustment({ origin: 'export', failureId,
          exportOptions: {
            exportFormat: snapshot.export_format,
            exportTemplateScope: snapshot.export_template_scope,
            unifyHeadingNumbering: snapshot.unify_heading_numbering,
          } });
        return { started: true };
      } catch (startError) {
        throw new Error(`${error.message}\n无法自动修复：${startError.message}`, { cause: error });
      }
    },

    /**
     * 按当前目录顺序组装已通过预检的原始 HTML，统一套用模板；格式自检保持严格校验。
     * 无法导出的单张图片在原位改为文字提示，按小节写入 warnings，不中断导出。
     */
    async build(snapshot, { onProgress, stats, developerLogger, layoutCheck = false, signal, captureFailures = true }) {
      let failureDetails = { phase: 'assemble' };
      // 错误现场必须在临时商务文档、图片目录被 finally 清理前交接；格式自检和导出测试不保留现场。
      const captureFailure = (error, details = {}) => {
        if (captureFailures && !layoutCheck && !signal?.aborted) captureExportFailure(app, snapshot, error, { ...failureDetails, ...details });
      };
      try {
        signal?.throwIfAborted();
        const hasTemplate = technicalPlanStore.hasBidTemplate();
        const assembled = Boolean(technicalPlanStore.hasAssembledBidTemplate?.());
        const templatePayload = hasTemplate ? technicalPlanStore.readBidTemplateChapterMetadata() : null;
        const activeBusinessChapterIds = new Set(
          templatePayload ? collectActiveBidTemplateChapterIds(templatePayload, snapshot.outline) : [],
        );
        const entries = collectOutlineExportEntries(
          snapshot.outline,
          snapshot.export_template_scope === 'ai-only',
          1,
          '',
          activeBusinessChapterIds,
        );
        const templateChapters = new Map((templatePayload?.chapters || [])
          .filter(chapter => chapter.id)
          .map(chapter => [chapter.id, chapter]));
        const businessIds = new Set(entries
          .filter(({ item }) => (
            !item.children?.length
            && !isEffectiveHtmlBodyLeaf(item, activeBusinessChapterIds)
            && item.content_mode !== 'directory-generate'
            && templateChapters.has(item.id)
            && !templateChapters.get(item.id).generated
          ))
          .map(({ item }) => item.id));
        const externalDocxIds = new Set(snapshot.externalBoqDocxInput
          ? entries.filter(({ item }) => !item.children?.length && item.content_mode === 'priced-boq').map(({ item }) => item.id)
          : []);
        // 商务生成模板按所挂目录叶子归组：body 是只有标题的提取章节的正文，紧接该章；attach 带标题，放在该叶子内容之后。
        const generatedByNode = new Map();
        for (const chapter of templateChapters.values()) {
          if (!chapter.generated) continue;
          const after = chapter.generated.after;
          if (chapter.generated.mode === 'body' && !businessIds.has(after)) continue;
          generatedByNode.set(after, [...(generatedByNode.get(after) || []), chapter]);
        }
        for (const [after, chapters] of generatedByNode) {
          generatedByNode.set(after, [...chapters.filter(chapter => chapter.generated.mode === 'body'), ...chapters.filter(chapter => chapter.generated.mode === 'attach')]);
        }
        const usedGenerated = [];
        // 目录在第一个目录生成小节处按实际页码生成；目录页只允许一个，老项目多出的保留待填写提示。
        const tocItems = entries.filter(({ item }) => !item.children?.length && item.content_mode === 'directory-generate').map(({ item }) => item);
        const tocId = tocItems[0]?.id;
        // 前置页：目录生成小节是一级节点时，它之前的一级节点（含子树）和它自己是封面等前置页；
        // 目录编号已由 numberOutline() 统一排除前置页和目录生成节点，导出直接使用 item.number。
        const tocTopIndex = entries.findIndex(({ item, level }) => level === 1 && item.id === tocId);
        const exportNumbers = entries.map(({ item }) => item.number || '');
        const numberAttribute = number => (number ? ` data-yb-outline-number="${number}"` : '');
        // 页面归属：模版章节和外部 Word 章节单独成组并使用各自原文档页面；父目录跟随首个子目录，避免孤立标题页。
        const pageKinds = new Array(entries.length);
        for (let index = entries.length - 1; index >= 0; index -= 1) {
          const { item, level, sectionTemplate } = entries[index];
          pageKinds[index] = item.children?.length && entries[index + 1]?.level > level
            ? pageKinds[index + 1]
            : businessIds.has(item.id) ? 'business'
              : externalDocxIds.has(item.id) ? `external:${item.id}`
                : String(sectionTemplate);
        }
        // 页码引用：被引用小节的起点为自身条目，终点为子树最后一个条目；HTML 范围写锚点标记，商务章节带锚点属性，由转换器换成书签。
        const rulePageTables = assembled ? technicalPlanStore.readRulePageTables() : null;
        // 被引用的小节来自规则表结果和商务字段值中的页码引用。
        const referencedIds = collectReferencedNodeIds(rulePageTables);
        if (assembled) {
          collectPageRefNodeIds((technicalPlanStore.readBidTemplateFields().fields || []).map(field => field.value).filter(value => typeof value === 'string'), referencedIds);
        }
        const anchorStarts = new Map();
        const anchorEnds = new Map();
        const addAnchor = (map, index, id) => map.set(index, [...(map.get(index) || []), id]);
        for (const [index, { item, level }] of entries.entries()) {
          if (!referencedIds.has(item.id)) continue;
          let end = index;
          while (end + 1 < entries.length && entries[end + 1].level > level) end += 1;
          addAnchor(anchorStarts, index, item.id);
          addAnchor(anchorEnds, end, item.id);
        }
        const anchorMarkers = (ids = [], kind) => ids.map(id => `<p>YIBIAOANCHOR:${kind}:${id}</p>\n`).join('');
        const unRuledChapters = !rulePageTables && entries.some(({ item }) => businessIds.has(item.id) && templateChapters.get(item.id)?.rule_page);
        const isCoverFront = index => tocTopIndex > 0 && index < tocTopIndex;
        // 商务生成模板作为商务章节范围插在所挂叶子之后，页面组跟随该叶子；该叶子及祖先的终点锚点移到最后一个生成章节上，页码引用覆盖附后的内容。
        // attach 的标题比所挂叶子低一级、不编号；前置页（目录之前）的章节标题保持模版原样，且封面页不显示页眉页脚与页码。
        const pushGenerated = (chapters, { index, level, useTemplate, pageKind }) => chapters.forEach((chapter, order) => {
          usedGenerated.push(chapter);
          ranges.push({
            business: {
              id: chapter.id,
              title: chapter.title,
              level: chapter.generated.mode === 'body' ? level : Math.min(level + 1, 6),
              number: '',
              anchorStart: [],
              anchorEnd: order === chapters.length - 1 ? anchorEnds.get(index) || [] : [],
              generated: chapter.generated.mode,
              front: index <= tocTopIndex,
              coverPage: isCoverFront(index),
            },
            useTemplate,
            pageKind,
          });
        });
        const ranges = [];
        const layoutSources = [];
        const warnings = [];
        const tocNotes = tocItems.length > 1
          ? [`目录中有 ${tocItems.length} 个“目录生成”小节，只在“${[tocItems[0].number, tocItems[0].title].filter(Boolean).join(' ')}”生成目录，其余保留待填写提示，请删除多余小节`]
          : [];
        let skippedCount = 0;
        // 图片引用所属小节及各小节无法导出的图片原因，转换结束后按小节汇总提示。
        const imageSections = new Map();
        const imageFailures = new Map();
        const recordImages = (label, references) => {
          for (const reference of references) imageSections.set(reference, new Set(imageSections.get(reference)).add(label));
        };
        const recordImageFailure = (label, reason) => imageFailures.set(label, [...(imageFailures.get(label) || []), reason]);
        // 仅自检副本携带定位标记，转换器会将其替换为不可见书签。
        const mark = (html, source) => {
          const name = `yb_layout_${layoutSources.length}`;
          layoutSources.push({ name, ...source });
          return `<p>YIBIAOLAYOUT:${name}</p>\n${html}`;
        };
        // 合并相邻同样式范围，完整章节只排版一次；混合父标题跟随首个子节点的页面，封面页与正文/总目录独立分节。
        const append = (html, useTemplate, pageKind, coverPage = false) => {
          const previous = ranges.at(-1);
          if (previous && !previous.business && !previous.external && previous.useTemplate === useTemplate && previous.pageKind === pageKind && Boolean(previous.coverPage) === Boolean(coverPage)) previous.html += `\n${html}`;
          else ranges.push({ html, useTemplate, pageKind, coverPage });
        };
        const reportEntry = (index, label) => onProgress?.({ phase: 'running', progress: 10 + Math.round((index + 1) / entries.length * 40), message: `正在读取正文 ${index + 1}/${entries.length}：${label}`, warnings: [], ...stats });
        for (const [index, entry] of entries.entries()) {
          const { item, level, useTemplate } = entry;
          const coverPage = isCoverFront(index);
          if (level > 6) throw new Error('当前转换器最多支持六级章节标题');
          const label = [item.number, item.title].filter(Boolean).join(' ');
          if (externalDocxIds.has(item.id)) {
            const generated = (generatedByNode.get(item.id) || []).filter(chapter => chapter.generated.mode === 'attach');
            const number = snapshot.unify_heading_numbering === false ? '' : exportNumbers[index];
            ranges.push({ external: { id: item.id, input: snapshot.externalBoqDocxInput, title: item.title, level, number, anchorStart: anchorStarts.get(index) || [], anchorEnd: generated.length ? [] : anchorEnds.get(index) || [], front: index <= tocTopIndex, coverPage }, useTemplate, pageKind: `external:${item.id}` });
            pushGenerated(generated, { index, level, useTemplate, pageKind: `external:${item.id}` });
            reportEntry(index, label);
            continue;
          }
          if (businessIds.has(item.id)) {
            // 模版章节使用自带的标题段，不另写程序标题；关闭按模板统一标题序号时，已提取商务模版章节不加导出编号，其余章节编号仍按目录顺延。
            const generated = generatedByNode.get(item.id) || [];
            const number = snapshot.unify_heading_numbering === false ? '' : exportNumbers[index];
            ranges.push({ business: { id: item.id, title: item.title, level, number, anchorStart: anchorStarts.get(index) || [], anchorEnd: generated.length ? [] : anchorEnds.get(index) || [], front: index <= tocTopIndex, coverPage }, useTemplate, pageKind: 'business' });
            pushGenerated(generated, { index, level, useTemplate, pageKind: 'business' });
            reportEntry(index, label);
            continue;
          }
          let body = '';
          try {
            if (!item.children?.length) {
              if (isEffectiveHtmlBodyLeaf(item, activeBusinessChapterIds)) {
                const file = aiSectionFile(item);
                const section = readAiSection(snapshot.workspaceDir, file);
                if (section.reason) {
                  if (layoutCheck) throw new Error(section.detail);
                  skippedCount += 1;
                  warnings.push(`小节 ${label} 未导出正文：${section.reason}`);
                  body = `<p><em>${escapeHtml(formatPendingMark('本节正文（未生成完成）'))}</em></p>`;
                } else if (layoutCheck) {
                  const problems = findHtmlStructureIssues(section.body);
                  if (problems.length) throw new Error(`正文结构不完整：${problems.slice(0, 3).join('；')}`);
                  const { $ } = section;
                  const blocks = $.root().children().toArray();
                  body = blocks.map((node, blockIndex) => mark($.html(node), {
                    section_id: item.id, file, block_index: blockIndex,
                    image: node.name === 'figure' || $(node).find('figure').length > 0,
                    figure_ids: $(node).find('figure').addBack('figure').map((_i, figure) => $(figure).attr('id')).get(),
                    text: $(node).text().slice(0, 160),
                  })).join('\n');
                  recordImages(label, $('img').map((_i, img) => $(img).attr('data-yb-asset-ref')).get());
                } else {
                  // 按小节独立解析后的序列化结果拼装（不回写源文件），与预检、小节 Word 和预览的解析一致；
                  // 小节内多余的结束标签等不会在整本拼装后关闭外层范围、把后续正文挤出范围。
                  body = section.$.html();
                  recordImages(label, section.$('img').map((_i, img) => section.$(img).attr('data-yb-asset-ref')).get());
                }
              } else if (item.id === tocId) {
                // 转换器把标记段落换成 Word 目录。
                body = '<p>YIBIAOTOC</p>';
              } else {
                const message = getPendingContentModeMessage(item);
                body = message ? `<p><em>${escapeHtml(formatPendingMark(message))}</em></p>` : '';
              }
            }
          } catch (error) {
            throw new Error(`小节 ${label} 导出失败：${error.message}`, { cause: error });
          }
          // 显式记录导出编号，正文内部标题不能改变后续目录编号；前置页不写编号。
          const heading = `<h${level}${numberAttribute(exportNumbers[index])}>${escapeHtml(item.title)}</h${level}>`;
          const generated = (generatedByNode.get(item.id) || []).filter(chapter => chapter.generated.mode === 'attach');
          append(`${anchorMarkers(anchorStarts.get(index), 'S')}${layoutCheck ? mark(heading, { section_id: item.id, heading: level }) : heading}\n${body}${!generated.length && anchorEnds.has(index) ? `\n${anchorMarkers(anchorEnds.get(index), 'E')}` : ''}`, useTemplate, pageKinds[index], coverPage);
          pushGenerated(generated, { index, level, useTemplate, pageKind: pageKinds[index] });
          reportEntry(index, label);
        }
        const html = ranges.map(range => (range.business
          ? `<section data-yb-business-chapter="${escapeHtml(range.business.id)}" data-yb-business-level="${range.business.level}" data-yb-business-title="${escapeHtml(range.business.title)}"${numberAttribute(range.business.number)} data-yb-anchor-start="${range.business.anchorStart.join(' ')}" data-yb-anchor-end="${range.business.anchorEnd.join(' ')}"${range.business.generated ? ` data-yb-generated="${range.business.generated}"` : ''}${range.business.front ? ' data-yb-front-page="true"' : ''}${range.business.coverPage ? ' data-yb-cover-page="true"' : ''} data-yb-export-template="${range.useTemplate}" data-yb-export-page-template="${range.pageKind}"></section>`
          : range.external
            ? `<section data-yb-external-chapter="${escapeHtml(range.external.id)}" data-yb-business-level="${range.external.level}" data-yb-business-title="${escapeHtml(range.external.title)}"${numberAttribute(range.external.number)} data-yb-anchor-start="${range.external.anchorStart.join(' ')}" data-yb-anchor-end="${range.external.anchorEnd.join(' ')}"${range.external.front ? ' data-yb-front-page="true"' : ''}${range.external.coverPage ? ' data-yb-cover-page="true"' : ''} data-yb-export-template="${range.useTemplate}" data-yb-export-page-template="${range.pageKind}"></section>`
            : `<section${range.coverPage ? ' data-yb-cover-page="true"' : ''} data-yb-export-template="${range.useTemplate}" data-yb-export-page-template="${range.pageKind}">${range.html}</section>`)).join('\n');
        const externalChapters = [...externalDocxIds].map(id => ({ id, input: snapshot.externalBoqDocxInput }));
        developerLogger?.write('export.technical_plan.html.assembled', { section_count: entries.length, skipped_section_count: warnings.length, business_chapter_count: businessIds.size, external_chapter_count: externalChapters.length, html_chars: html.length, image_count: cheerio.load(html)('img').length });
        failureDetails = { phase: 'business', html,
          sections: entries.map(({ item }) => ({ id: item.id, number: item.number, title: item.title,
            file: isEffectiveHtmlBodyLeaf(item, activeBusinessChapterIds) ? aiSectionFile(item) : undefined })),
          ranges: ranges.map(range => range.business || range.external || { pageKind: range.pageKind, useTemplate: range.useTemplate }) };
        let business = null;
        if (businessIds.size || usedGenerated.length) {
          if (assembled) {
            onProgress?.({ phase: 'running', progress: 52, message: '正在按已确认的字段值生成商务模版。', warnings: [], ...stats });
            business = await renderBusinessTemplateForExport({ workspaceStore: technicalPlanStore, credentialLibraryService, openXmlHelperService, signal, onFailure: captureFailure });
          } else {
            onProgress?.({ phase: 'running', progress: 52, message: '正在读取原始投标模版章节。', warnings: [], ...stats });
            business = {
              input: technicalPlanStore.getBidTemplateSourceRelativePath(),
              fields: [],
              missingImages: new Set(),
              cleanup() {},
            };
          }
        }
        onProgress?.({ phase: 'running', progress: 55, message: '正在按当前模板转换整本 Word。', warnings: [], ...stats });
        let result;
        try {
          failureDetails.phase = 'convert';
          signal?.throwIfAborted();
          result = await openXmlHelperService.createRestrictedHtmlDocx(html, snapshot.export_format, {
            assetRoot: snapshot.workspaceDir, copyAssets: true, wholeDocument: true, tocMeasure: !layoutCheck,
            signal, onFailure: (error, details) => captureFailure(error, {
              ...details, businessInput: business ? path.resolve(technicalPlanStore.getContentWordOutputDir(), '..', business.input) : undefined,
            }),
            ...(business ? { businessTemplate: { input: business.input, chapters: [...[...businessIds].map(id => templateChapters.get(id)), ...usedGenerated] } } : {}),
            ...(externalChapters.length ? { externalChapters } : {}),
          });
        } finally {
          business?.cleanup();
        }
        // 格式自检只看版面，目录和页码引用保留等宽占位，不测量页码。
        let bytes = result.bytes;
        failureDetails.phase = 'page-numbers';
        signal?.throwIfAborted();
        if (result.pageRefs?.missingCount) tocNotes.push(`${result.pageRefs.missingCount} 处页码引用的小节未导出，已标为待填写`);
        if (unRuledChapters) tocNotes.push('规则和页码小节尚未编制：请在生成正文页重新编制后再导出');
        if (!layoutCheck && (result.toc?.entries?.length || result.pageRefs?.count)) {
          const filled = await fillTableOfContents({
            bytes, toc: result.toc, tocOnlyBytes: result.tocOnlyBytes, pageRefs: result.pageRefs, openXmlHelperService, developerLogger, signal,
            onProgress: (progress, message) => onProgress?.({ phase: 'running', progress, message, warnings: [], ...stats }),
          });
          bytes = filled.bytes;
          tocNotes.push(...filled.notes);
        }
        warnings.push(...tocNotes);
        for (const { assetRef, reason } of result.imageWarnings) {
          for (const label of imageSections.get(assetRef)) recordImageFailure(label, reason);
        }
        let failedImageCount = 0;
        for (const [label, reasons] of imageFailures) {
          failedImageCount += reasons.length;
          warnings.push(`小节 ${label} 有 ${reasons.length} 张图片无法导出，已在原位置用文字标出：${[...new Set(reasons)].join('；')}`);
        }
        if (failedImageCount) developerLogger?.write('export.technical_plan.images.skipped', { image_count: failedImageCount, sections: Object.fromEntries(imageFailures) });
        // 商务模版未填写项与已删除的资信库图片都在原位置保留占位，签章位置已留白，不计入未填写。
        const businessNotes = business ? [
          ...[countPendingUnits(business.fields, result.businessFieldIds)].filter(Boolean)
            .map(count => `商务模版 ${count} 项未填写，已保留占位`),
          ...(business.missingImages.size ? [`商务模版 ${business.missingImages.size} 项所选图片已从资信库删除，已保留占位`] : []),
          ...result.businessWarnings,
        ] : [];
        warnings.push(...businessNotes);
        // 正文、商务占位和程序提示中需要用户补充的位置统一为“【待填写】”，提示总数和搜索关键词。
        const pendingNote = result.pendingMarkCount ? `共 ${result.pendingMarkCount} 处“待填写”：在 Word 中搜索“待填写”逐项补充` : '';
        if (pendingNote) warnings.push(pendingNote);
        return {
          buffer: Buffer.from(bytes), warnings, stats,
          ...(warnings.length ? { message: `Word 已导出，${[
            skippedCount ? `其中 ${skippedCount} 个 AI 小节未完成，仅保留标题，请完成后重新导出` : '',
            failedImageCount ? `${failedImageCount} 张图片无法导出，已在原位置用文字标出，请打开文档核对` : '',
            ...tocNotes,
            ...businessNotes,
            pendingNote,
          ].filter(Boolean).join('；')}。` } : {}),
          ...(layoutCheck ? { layoutSources } : {}),
        };
      } catch (error) {
        captureFailure(error);
        throw error;
      }
    },
  };
}

module.exports = { createTechnicalPlanExport };
