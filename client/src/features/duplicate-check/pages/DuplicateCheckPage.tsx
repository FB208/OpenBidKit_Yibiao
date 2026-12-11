import { useEffect, useMemo, useRef, useState } from 'react';
import { trackPageView } from '../../../shared/analytics/analytics';
import { AppDialog, FloatingToolbar, isLibreOfficeRequiredMessage, ProgressBar, ToolbarArrowLeftIcon, ToolbarArrowRightIcon, ToolbarDocumentIcon, UploadBoard, UploadEmpty, UploadFilePill, UploadRow, useDocumentParseNotice, useToast } from '../../../shared/ui';
import type { FloatingToolbarGroup } from '../../../shared/ui';
import { hasExportableDuplicateResults } from '../exportState';
import type { DuplicateAnalysisStatus, DuplicateAnalysisTabId, DuplicateCheckStep, DuplicateCheckTaskState, DuplicateCheckWorkspaceState, DuplicateContentAnalysisState, DuplicateImageAnalysisState, DuplicateMetadataAnalysisState, DuplicateOutlineAnalysisState, LocalFileSelection } from '../../../shared/types';

const guideItems = [
  '同设备、同用户、同一个 WPS 账号、时间相近等问题，一秒锁定。',
  '可选上传招标文件，多份投标文件都引用了招标文件中的内容，不算重复。',
  '图片基于哈希校验，只能识别同一张图片，截图、压缩等相似图片筛不出来。',
];

const dimensions = [
  { title: '元数据', text: '检查设备、账号、编辑时间、作者等隐藏信息。' },
  { title: '目录', text: '比对章节结构和标题顺序，识别模板化复制。' },
  { title: '正文', text: '筛查段落、表格和关键描述的重复内容。' },
  { title: '图片', text: '对原图做哈希校验，定位完全一致的图片。' },
];

const analysisTabs: Array<{
  id: DuplicateAnalysisTabId;
  label: string;
}> = [
  { id: 'metadata', label: '元数据' },
  { id: 'outline', label: '目录' },
  { id: 'content', label: '正文' },
  { id: 'image', label: '图片' },
];

const defaultAnalysisTab: DuplicateAnalysisTabId = 'metadata';
const steps: DuplicateCheckStep[] = ['upload', 'analysis'];
const stepLabels: Record<DuplicateCheckStep, string> = {
  upload: '选择标书',
  analysis: '查重结果',
};

function formatFileSize(size: number) {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

function formatDate(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '-';
  return date.toLocaleString('zh-CN', { hour12: false });
}

function FilePill({ file, onRemove, disabled = false }: { file: LocalFileSelection; onRemove: () => void; disabled?: boolean }) {
  return (
    <UploadFilePill
      badge={file.extension.replace('.', '').slice(0, 4).toUpperCase() || 'DOC'}
      name={file.file_name}
      meta={`${formatFileSize(file.size)} · ${formatDate(file.modified_at)}`}
      onRemove={onRemove}
      removeDisabled={disabled}
      removeAriaLabel={`删除 ${file.file_name}`}
    />
  );
}

function statusLabel(status: DuplicateAnalysisStatus) {
  if (status === 'running') return '分析中';
  if (status === 'success') return '已完成';
  if (status === 'error') return '有错误';
  return '待分析';
}

function progressText(progress?: { completed: number; total: number }) {
  if (!progress?.total) return '0/0';
  return `${progress.completed}/${progress.total}`;
}

function fileIndexLabel(index: number) {
  let value = index;
  let label = '';
  do {
    label = String.fromCharCode(65 + (value % 26)) + label;
    value = Math.floor(value / 26) - 1;
  } while (value >= 0);
  return label;
}

function buildFileLabelMap(files: LocalFileSelection[]) {
  return new Map(files.map((file, index) => [file.id, fileIndexLabel(index)]));
}

function formatDuplicateSentenceText(normalized: string, sentence: string) {
  const text = normalized || sentence;
  return text.length > 600 ? `${text.slice(0, 600)}...` : text;
}

function formatImageLocationSentence(value: string) {
  return value.length > 72 ? `${value.slice(0, 72)}...` : value;
}

function createDuplicateCheckSignature(files: LocalFileSelection[]) {
  const source = files
    .map((file) => `${file.file_path}|${file.size}|${file.modified_at}`)
    .join('\n');
  const bytes = new TextEncoder().encode(source);
  const words = new Uint32Array(80);
  const paddedLength = (((bytes.length + 8) >> 6) + 1) << 6;
  const padded = new Uint8Array(paddedLength);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const bitLength = bytes.length * 8;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLength - 4, bitLength, false);

  let h0 = 0x67452301;
  let h1 = 0xefcdab89;
  let h2 = 0x98badcfe;
  let h3 = 0x10325476;
  let h4 = 0xc3d2e1f0;

  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let index = 0; index < 16; index += 1) words[index] = view.getUint32(offset + index * 4, false);
    for (let index = 16; index < 80; index += 1) {
      words[index] = rotateLeft(words[index - 3] ^ words[index - 8] ^ words[index - 14] ^ words[index - 16], 1);
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;

    for (let index = 0; index < 80; index += 1) {
      let f = 0;
      let k = 0;
      if (index < 20) {
        f = (b & c) | (~b & d);
        k = 0x5a827999;
      } else if (index < 40) {
        f = b ^ c ^ d;
        k = 0x6ed9eba1;
      } else if (index < 60) {
        f = (b & c) | (b & d) | (c & d);
        k = 0x8f1bbcdc;
      } else {
        f = b ^ c ^ d;
        k = 0xca62c1d6;
      }

      const temp = (rotateLeft(a, 5) + f + e + k + words[index]) >>> 0;
      e = d;
      d = c;
      c = rotateLeft(b, 30);
      b = a;
      a = temp;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
  }

  return [h0, h1, h2, h3, h4].map((value) => value.toString(16).padStart(8, '0')).join('');
}

function rotateLeft(value: number, bits: number) {
  return (value << bits) | (value >>> (32 - bits));
}

function DuplicateFileCodeBar({ files }: { files: LocalFileSelection[] }) {
  return (
    <div className="duplicate-file-codebar" aria-label="投标文件编号">
      {files.map((file, index) => (
        <span key={file.id} title={file.file_name}>
          <strong>{fileIndexLabel(index)}</strong>{file.file_name}
        </span>
      ))}
    </div>
  );
}

function PaginationControls({ page, pageSize, total, onPageChange }: { page: number; pageSize: number; total: number; onPageChange: (page: number) => void }) {
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  return (
    <div className="duplicate-pagination">
      <span>第 {Math.min(page, totalPages)} / {totalPages} 页，共 {total} 条</span>
      <div>
        <button type="button" onClick={() => onPageChange(Math.max(1, page - 1))} disabled={page <= 1}>上一页</button>
        <button type="button" onClick={() => onPageChange(Math.min(totalPages, page + 1))} disabled={page >= totalPages}>下一页</button>
      </div>
    </div>
  );
}

function DuplicateMetadataPane({ analysis, bidFiles }: { analysis?: DuplicateMetadataAnalysisState; bidFiles: LocalFileSelection[] }) {
  const isRunning = analysis?.status === 'running';
  const isDone = analysis?.status === 'success' || analysis?.status === 'error';
  const rows = analysis?.rows || [];
  const files = analysis?.files?.length ? analysis.files : bidFiles.map((file) => ({ file_id: file.id, file_name: file.file_name, status: 'pending' as const, metadata: [] }));

  return (
    <div className="duplicate-metadata-panel">
      <div className="duplicate-metadata-status-grid">
        <article>
          <span>正文内容提取</span>
          <strong>{progressText(analysis?.contentExtraction)}</strong>
          <small>{statusLabel(analysis?.contentExtraction?.status || 'pending')}</small>
        </article>
        <article>
          <span>元数据提取</span>
          <strong>{progressText(analysis?.metadataExtraction)}</strong>
          <small>{statusLabel(analysis?.metadataExtraction?.status || 'pending')}</small>
        </article>
      </div>

      {!analysis && (
        <div className="duplicate-analysis-empty">
          <strong>等待启动元数据分析</strong>
          <p>首次进入查重结果后，会自动并发执行正文内容提取和投标文件元数据提取。</p>
        </div>
      )}

      {analysis && !rows.length && (
        <div className="duplicate-analysis-empty">
          <strong>{isRunning ? '正在提取元数据' : '暂无可对比元数据'}</strong>
          <p>{analysis.message || '请稍候，文件较多时需要一定时间。'}</p>
        </div>
      )}

      {rows.length > 0 && (
        <div className="duplicate-metadata-table-wrap">
          <table className="duplicate-metadata-table">
            <thead>
              <tr>
                <th>元数据项</th>
                {files.map((file) => <th key={file.file_id} title={file.file_name}>{file.file_name}</th>)}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.key}>
                  <th>{row.label}</th>
                  {files.map((file) => {
                    const duplicated = row.duplicate_file_ids.includes(file.file_id);
                    const sameDay = row.same_day_file_ids?.includes(file.file_id);
                    return (
                      <td key={file.file_id} className={duplicated ? 'is-duplicate' : sameDay ? 'is-same-day' : undefined}>
                        {row.values[file.file_id] || '-'}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {isDone && analysis?.contentFiles?.some((file) => file.status === 'error') && (
        <p className="duplicate-analysis-warning">部分文件正文提取失败，可重新选择文件后再分析。</p>
      )}
    </div>
  );
}

function DuplicateOutlinePane({ analysis, bidFiles }: { analysis?: DuplicateOutlineAnalysisState; bidFiles: LocalFileSelection[] }) {
  const { showToast } = useToast();
  const [page, setPage] = useState(1);
  const pageSize = 50;
  const labelMap = useMemo(() => buildFileLabelMap(bidFiles), [bidFiles]);
  const files = analysis?.files || [];
  const successfulFiles = files.filter((file) => file.status === 'success');
  const duplicateGroups = analysis?.duplicateGroups || [];
  const totalPages = Math.max(1, Math.ceil(duplicateGroups.length / pageSize));
  const currentPage = Math.min(page, totalPages);
  const pageItems = duplicateGroups.slice((currentPage - 1) * pageSize, currentPage * pageSize);

  useEffect(() => setPage(1), [duplicateGroups.length]);

  function getOutlineGroupText(group: DuplicateOutlineAnalysisState['duplicateGroups'][number]) {
    const firstPath = group.file_ids.map((fileId) => group.paths[fileId]?.[0]).find(Boolean);
    return group.type === 'duplicate' && firstPath ? firstPath : group.title || firstPath || '未识别目录';
  }

  async function handleCopyOutline(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      showToast('已复制重复目录', 'success');
    } catch {
      showToast('复制重复目录失败', 'error');
    }
  }

  if (!analysis) {
    return <div className="duplicate-analysis-empty"><strong>等待目录分析</strong><p>元数据提取完成后会自动开始目录分析。</p></div>;
  }

  return (
    <div className="duplicate-match-panel">
      <DuplicateFileCodeBar files={bidFiles} />
      {duplicateGroups.length ? (
        <section className="duplicate-match-card">
          <div className="duplicate-match-card-head">
            <strong>重复目录</strong>
            <span>{analysis.message} · 已排除招标目录 {analysis.tenderMatchedItemCount} 项</span>
          </div>
          <div className="duplicate-sentence-list duplicate-outline-list">
            {pageItems.map((group) => {
              const text = getOutlineGroupText(group);
              return (
                <article key={group.id}>
                  <div className="duplicate-sentence-content">
                    <p>
                      {text}
                      <button
                        type="button"
                        className="duplicate-sentence-copy"
                        onClick={() => void handleCopyOutline(text)}
                        aria-label="复制重复目录"
                      >
                        复制
                      </button>
                    </p>
                  </div>
                  <div className="duplicate-file-badges">
                    {group.file_ids.map((fileId) => {
                      const count = group.paths[fileId]?.length || group.item_ids[fileId]?.length || 1;
                      return (
                        <span key={fileId} title={bidFiles.find((file) => file.id === fileId)?.file_name || fileId}>
                          {labelMap.get(fileId) || '?'}{count > 1 ? ` x${count}` : ''}
                        </span>
                      );
                    })}
                  </div>
                </article>
              );
            })}
          </div>
          <PaginationControls page={currentPage} pageSize={pageSize} total={duplicateGroups.length} onPageChange={setPage} />
        </section>
      ) : (
        <div className="duplicate-analysis-empty">
          <strong>{analysis.status === 'running' ? '正在分析目录' : '未发现重复目录'}</strong>
          <p>{analysis.status === 'running' ? analysis.message : successfulFiles.length > 0 ? '未发现投标文件之间的目录重复；来自招标文件的目录项已自动排除。' : '暂无可用目录结果。'}</p>
        </div>
      )}
    </div>
  );
}

function DuplicateContentPane({ analysis, bidFiles }: { analysis?: DuplicateContentAnalysisState; bidFiles: LocalFileSelection[] }) {
  const { showToast } = useToast();
  const [page, setPage] = useState(1);
  const pageSize = 50;
  const labelMap = useMemo(() => buildFileLabelMap(bidFiles), [bidFiles]);
  const duplicateSentences = analysis?.duplicateSentences || [];
  const totalPages = Math.max(1, Math.ceil(duplicateSentences.length / pageSize));
  const currentPage = Math.min(page, totalPages);
  const pageItems = duplicateSentences.slice((currentPage - 1) * pageSize, currentPage * pageSize);

  useEffect(() => setPage(1), [duplicateSentences.length]);

  async function handleCopySentence(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      showToast('已复制重复句子', 'success');
    } catch {
      showToast('复制重复句子失败', 'error');
    }
  }

  if (!analysis) {
    return <div className="duplicate-analysis-empty"><strong>等待正文比对</strong><p>正文内容提取完成后会自动开始句子级比对。</p></div>;
  }

  return (
    <div className="duplicate-match-panel">
      <DuplicateFileCodeBar files={bidFiles} />
      {duplicateSentences.length ? (
        <section className="duplicate-match-card">
          <div className="duplicate-match-card-head">
            <strong>重复句子</strong>
            <span>{analysis.message} · 已排除招标引用 {analysis.tenderMatchedSentenceCount} 句</span>
          </div>
          <div className="duplicate-sentence-list">
            {pageItems.map((item) => (
              <article key={item.id}>
                <div className="duplicate-sentence-content">
                  <p>
                    {formatDuplicateSentenceText(item.normalized, item.sentence)}
                    <button
                      type="button"
                      className="duplicate-sentence-copy"
                      onClick={() => void handleCopySentence(item.sentence || item.normalized)}
                      aria-label="复制重复句子"
                    >
                      复制
                    </button>
                  </p>
                </div>
                <div className="duplicate-file-badges">
                  {item.file_ids.map((fileId) => (
                    <span key={fileId} title={bidFiles.find((file) => file.id === fileId)?.file_name || fileId}>
                      {labelMap.get(fileId) || '?'}{item.occurrences[fileId] > 1 ? ` x${item.occurrences[fileId]}` : ''}
                    </span>
                  ))}
                </div>
              </article>
            ))}
          </div>
          <PaginationControls page={currentPage} pageSize={pageSize} total={duplicateSentences.length} onPageChange={setPage} />
        </section>
      ) : (
        <div className="duplicate-analysis-empty">
          <strong>{analysis.status === 'running' ? '正在比对正文' : '未发现重复句子'}</strong>
          <p>{analysis.status === 'running' ? analysis.message : '未发现投标文件之间的重复句子；引用招标文件的句子已自动排除。'}</p>
        </div>
      )}
    </div>
  );
}

function DuplicateImagePane({ analysis, bidFiles }: { analysis?: DuplicateImageAnalysisState; bidFiles: LocalFileSelection[] }) {
  const { showToast } = useToast();
  const [page, setPage] = useState(1);
  const pageSize = 24;
  const labelMap = useMemo(() => buildFileLabelMap(bidFiles), [bidFiles]);
  const duplicateImages = analysis?.duplicateImages || [];
  const totalPages = Math.max(1, Math.ceil(duplicateImages.length / pageSize));
  const currentPage = Math.min(page, totalPages);
  const pageItems = duplicateImages.slice((currentPage - 1) * pageSize, currentPage * pageSize);

  useEffect(() => setPage(1), [duplicateImages.length]);

  async function handleCopyImageLocation(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      showToast('已复制定位线索', 'success');
    } catch {
      showToast('复制定位线索失败', 'error');
    }
  }

  if (!analysis) {
    return <div className="duplicate-analysis-empty"><strong>等待图片比对</strong><p>正文内容提取完成后会自动按图片 hash 比对。</p></div>;
  }

  return (
    <div className="duplicate-match-panel">
      <DuplicateFileCodeBar files={bidFiles} />
      {duplicateImages.length ? (
        <section className="duplicate-match-card">
          <div className="duplicate-match-card-head">
            <strong>重复图片</strong>
            <span>{analysis.message} · 共识别 {analysis.totalImageCount} 张图片</span>
          </div>
          <div className="duplicate-image-grid">
            {pageItems.map((item) => {
              const locationEntries = item.file_ids.flatMap((fileId) => {
                const location = item.locations?.[fileId]?.[0];
                return location ? [{ fileId, location }] : [];
              });
              return (
                <article key={item.id}>
                  <div className="duplicate-image-preview">
                    <img src={item.preview_url} alt={`重复图片 ${item.hash.slice(0, 10)}`} loading="lazy" />
                  </div>
                  <strong>Hash {item.hash.slice(0, 12)}</strong>
                  <div className="duplicate-file-badges">
                    {item.file_ids.map((fileId) => (
                      <span key={fileId} title={bidFiles.find((file) => file.id === fileId)?.file_name || fileId}>
                        {labelMap.get(fileId) || '?'}{item.occurrences[fileId] > 1 ? ` x${item.occurrences[fileId]}` : ''}
                      </span>
                    ))}
                  </div>
                  {locationEntries.length > 0 && (
                    <div className="duplicate-image-locations">
                      {locationEntries.map((entry) => (
                        <div key={entry.fileId} className="duplicate-image-location">
                          <span>{labelMap.get(entry.fileId) || '?'}：{entry.location.directory || '未识别目录'}</span>
                          <p title={entry.location.previous_sentence || undefined}>前文：{entry.location.previous_sentence ? formatImageLocationSentence(entry.location.previous_sentence) : '未提取到图片前文'}</p>
                          <button type="button" onClick={() => void handleCopyImageLocation(entry.location.previous_sentence)} disabled={!entry.location.previous_sentence}>复制定位线索</button>
                        </div>
                      ))}
                    </div>
                  )}
                </article>
              );
            })}
          </div>
          <PaginationControls page={currentPage} pageSize={pageSize} total={duplicateImages.length} onPageChange={setPage} />
        </section>
      ) : (
        <div className="duplicate-analysis-empty">
          <strong>{analysis.status === 'running' ? '正在比对图片' : '未发现重复图片'}</strong>
          <p>{analysis.status === 'running' ? analysis.message : '未发现投标文件之间完全相同的图片。'}</p>
        </div>
      )}
    </div>
  );
}

function DuplicateAnalysisPane({ activeTab, onTabChange, metadataAnalysis, outlineAnalysis, contentAnalysis, imageAnalysis, bidFiles, startingAnalysis, cancelingAnalysis, onRerun, onCancel }: { activeTab: DuplicateAnalysisTabId; onTabChange: (tab: DuplicateAnalysisTabId) => void; metadataAnalysis?: DuplicateMetadataAnalysisState; outlineAnalysis?: DuplicateOutlineAnalysisState; contentAnalysis?: DuplicateContentAnalysisState; imageAnalysis?: DuplicateImageAnalysisState; bidFiles: LocalFileSelection[]; startingAnalysis: boolean; cancelingAnalysis: boolean; onRerun: () => void; onCancel: () => void }) {
  const activeItem = analysisTabs.find((item) => item.id === activeTab) || analysisTabs[0];
  const metadataStatus = metadataAnalysis?.status || 'pending';
  const metadataProgress = metadataAnalysis?.status === 'success' || metadataAnalysis?.status === 'error'
    ? 100
    : metadataAnalysis?.metadataExtraction?.total
      ? Math.round((metadataAnalysis.metadataExtraction.completed / metadataAnalysis.metadataExtraction.total) * 100)
      : 0;
  const analysisRunning = startingAnalysis || metadataStatus === 'running' || outlineAnalysis?.status === 'running' || contentAnalysis?.status === 'running' || imageAnalysis?.status === 'running';

  return (
    <section className="duplicate-analysis-panel">
      <div className="duplicate-page-title duplicate-analysis-title">
        <div>
          <span className="section-kicker">STEP 02</span>
          <h2>查重结果</h2>
        </div>
        {analysisRunning ? (
          <button type="button" className="secondary-action" onClick={onCancel} disabled={cancelingAnalysis}>
            {cancelingAnalysis ? '取消中...' : '取消查重'}
          </button>
        ) : (
          <button type="button" className="secondary-action" onClick={onRerun} disabled={!bidFiles.length}>
            重新查重
          </button>
        )}
      </div>

      <div className="duplicate-analysis-tabs" role="tablist" aria-label="标书查重维度">
        {analysisTabs.map((item) => {
          const isActive = item.id === activeTab;
          const status: DuplicateAnalysisStatus = item.id === 'metadata'
            ? metadataStatus
            : item.id === 'outline'
              ? outlineAnalysis?.status || 'pending'
              : item.id === 'content'
                ? contentAnalysis?.status || 'pending'
                : item.id === 'image'
                  ? imageAnalysis?.status || 'pending'
                  : 'pending';
          const progress = item.id === 'metadata'
            ? metadataProgress
            : item.id === 'outline'
              ? outlineAnalysis?.progress || 0
              : item.id === 'content'
                ? contentAnalysis?.progress || 0
                : item.id === 'image'
                  ? imageAnalysis?.progress || 0
                  : 0;
          const isRunning = status === 'running';

          return (
            <button
              type="button"
              className={`duplicate-analysis-tab${isActive ? ' is-active' : ''} is-${status}`}
              role="tab"
              aria-selected={isActive}
              aria-controls={`duplicate-analysis-panel-${item.id}`}
              id={`duplicate-analysis-tab-${item.id}`}
              key={item.id}
              onClick={() => onTabChange(item.id)}
            >
              <span className="duplicate-analysis-tab-main">
                <strong>{item.label}</strong>
                <em>{statusLabel(status)}</em>
              </span>
              {status !== 'pending' && (
                <ProgressBar value={progress} label={`${item.label}分析进度 ${progress}%`} />
              )}
            </button>
          );
        })}
      </div>

      <div
        className="duplicate-analysis-content"
        role="tabpanel"
        id={`duplicate-analysis-panel-${activeItem.id}`}
        aria-labelledby={`duplicate-analysis-tab-${activeItem.id}`}
      >
        {activeItem.id === 'metadata' ? (
          <DuplicateMetadataPane analysis={metadataAnalysis} bidFiles={bidFiles} />
        ) : activeItem.id === 'outline' ? (
          <DuplicateOutlinePane analysis={outlineAnalysis} bidFiles={bidFiles} />
        ) : activeItem.id === 'content' ? (
          <DuplicateContentPane analysis={contentAnalysis} bidFiles={bidFiles} />
        ) : activeItem.id === 'image' ? (
          <DuplicateImagePane analysis={imageAnalysis} bidFiles={bidFiles} />
        ) : (
          <>
            <span className="section-kicker">{activeItem.label}</span>
            <h3>{activeItem.label}查重结果区域</h3>
            <p>这里先保留内容骨架，后续接入查重任务后展示分析日志、重复项列表和处理结果。</p>
          </>
        )}
      </div>
    </section>
  );
}

function DuplicateCheckPage() {
  const [tenderFile, setTenderFile] = useState<LocalFileSelection | null>(null);
  const [tenderFiles, setTenderFiles] = useState<LocalFileSelection[]>([]);
  const [activeTenderFileId, setActiveTenderFileId] = useState('');
  const [bidFiles, setBidFiles] = useState<LocalFileSelection[]>([]);
  const [step, setStep] = useState<DuplicateCheckStep>('upload');
  const [activeAnalysisTab, setActiveAnalysisTab] = useState<DuplicateAnalysisTabId>(defaultAnalysisTab);
  const [metadataAnalysis, setMetadataAnalysis] = useState<DuplicateMetadataAnalysisState | undefined>();
  const [outlineAnalysis, setOutlineAnalysis] = useState<DuplicateOutlineAnalysisState | undefined>();
  const [contentAnalysis, setContentAnalysis] = useState<DuplicateContentAnalysisState | undefined>();
  const [imageAnalysis, setImageAnalysis] = useState<DuplicateImageAnalysisState | undefined>();
  const [analysisTask, setAnalysisTask] = useState<DuplicateCheckTaskState | undefined>();
  const [startingAnalysis, setStartingAnalysis] = useState(false);
  const [cancelingAnalysis, setCancelingAnalysis] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [busy, setBusy] = useState<'tender' | 'bid' | null>(null);
  const [exportingExcel, setExportingExcel] = useState(false);
  const [exportedExcelPath, setExportedExcelPath] = useState('');
  const [analyticsReady, setAnalyticsReady] = useState(false);
  const startedMetadataSignatureRef = useRef<string | null>(null);
  const currentAnalysisSignatureRef = useRef('');
  const hydratedRef = useRef(false);
  const documentParseNoticeIdsRef = useRef(new Set<string>());
  const { showToast } = useToast();
  const { showDocumentParseNotice } = useDocumentParseNotice();

  function applyDuplicateCheckState(state: DuplicateCheckWorkspaceState) {
    const nextTenderFiles = Array.isArray(state.tenderFiles) ? state.tenderFiles : state.tenderFile ? [state.tenderFile] : [];
    setTenderFile(state.tenderFile || nextTenderFiles[0] || null);
    setTenderFiles(nextTenderFiles);
    setActiveTenderFileId((current) => (nextTenderFiles.some((file) => file.id === current) ? current : nextTenderFiles[0]?.id || ''));
    setBidFiles(Array.isArray(state.bidFiles) ? state.bidFiles : []);
    setStep(state.step === 'analysis' ? 'analysis' : 'upload');
    setActiveAnalysisTab(analysisTabs.some((item) => item.id === state.activeAnalysisTab) ? state.activeAnalysisTab as DuplicateAnalysisTabId : defaultAnalysisTab);
    setMetadataAnalysis(state.metadataAnalysis);
    setOutlineAnalysis(state.outlineAnalysis);
    setContentAnalysis(state.contentAnalysis);
    setImageAnalysis(state.imageAnalysis);
    setAnalysisTask(state.analysisTask);
  }

  const totalSize = useMemo(() => bidFiles.reduce((sum, file) => sum + file.size, tenderFiles.reduce((tenderSum, file) => tenderSum + file.size, 0)), [bidFiles, tenderFiles]);
  const isAnalysisRunning = startingAnalysis
    || analysisTask?.status === 'running'
    || metadataAnalysis?.status === 'running'
    || outlineAnalysis?.status === 'running'
    || contentAnalysis?.status === 'running'
    || imageAnalysis?.status === 'running';
  const canGoNext = bidFiles.length > 0;
  const activeIndex = steps.indexOf(step);
  const isNextDisabled = activeIndex >= steps.length - 1 || !canGoNext;
  const nextTooltip = activeIndex >= steps.length - 1
    ? '当前已经是最后一步'
    : canGoNext
      ? `进入${stepLabels[steps[activeIndex + 1]]}`
      : '请先上传至少一份投标文件';

  useEffect(() => {
    if (!analyticsReady) return;

    trackPageView(step === 'analysis'
      ? `duplicate-check/analysis/${activeAnalysisTab}`
      : 'duplicate-check/upload');
  }, [activeAnalysisTab, analyticsReady, step]);

  useEffect(() => {
    let canceled = false;

    void window.yibiao?.duplicateCheck.loadState()
      .then((state) => {
        if (canceled || !state) return;
        applyDuplicateCheckState(state);
      })
      .catch((error) => {
        showToast(error instanceof Error ? error.message : '读取标书查重缓存失败', 'error');
      })
      .finally(() => {
        if (!canceled) {
          hydratedRef.current = true;
          setAnalyticsReady(true);
        }
      });

    return () => {
      canceled = true;
    };
  }, [showToast]);

  useEffect(() => {
    if (!hydratedRef.current) return;

    void window.yibiao?.duplicateCheck.saveUiState({ step, activeAnalysisTab })
      .catch((error) => {
        showToast(error instanceof Error ? error.message : '保存标书查重页面状态失败', 'error');
      });
  }, [activeAnalysisTab, showToast, step]);

  useEffect(() => {
    const unsubscribe = window.yibiao?.tasks?.onTaskEvent<unknown, unknown, DuplicateCheckWorkspaceState>((event) => {
      const state = event?.duplicateCheck;
      const patch = event?.duplicateCheckPatch;
      if (!state && !patch) return;
      const eventSignature = state?.metadataAnalysis?.signature
        || state?.outlineAnalysis?.signature
        || state?.contentAnalysis?.signature
        || state?.imageAnalysis?.signature
        || patch?.metadataAnalysis?.signature
        || patch?.outlineAnalysis?.signature
        || patch?.contentAnalysis?.signature
        || patch?.imageAnalysis?.signature;
      if (eventSignature && eventSignature !== currentAnalysisSignatureRef.current) return;
      setStartingAnalysis(false);
      const metadata = state?.metadataAnalysis || patch?.metadataAnalysis;
      metadata?.contentFiles?.forEach((file) => {
        const noticeId = `content:${file.file_id}`;
        if (file.status === 'error'
          && isLibreOfficeRequiredMessage(file.error)
          && !documentParseNoticeIdsRef.current.has(noticeId)) {
          documentParseNoticeIdsRef.current.add(noticeId);
          showDocumentParseNotice(file.error);
        }
      });
      if (state) applyDuplicateCheckState(state);
      if (patch && Object.prototype.hasOwnProperty.call(patch, 'metadataAnalysis')) {
        setMetadataAnalysis((prev) => patch.metadataAnalysis === undefined
          ? undefined
          : { ...(prev || ({} as DuplicateMetadataAnalysisState)), ...patch.metadataAnalysis } as DuplicateMetadataAnalysisState);
      }
      if (patch && Object.prototype.hasOwnProperty.call(patch, 'outlineAnalysis')) {
        setOutlineAnalysis((prev) => patch.outlineAnalysis === undefined
          ? undefined
          : { ...(prev || ({} as DuplicateOutlineAnalysisState)), ...patch.outlineAnalysis } as DuplicateOutlineAnalysisState);
      }
      if (patch && Object.prototype.hasOwnProperty.call(patch, 'contentAnalysis')) {
        setContentAnalysis((prev) => patch.contentAnalysis === undefined
          ? undefined
          : { ...(prev || ({} as DuplicateContentAnalysisState)), ...patch.contentAnalysis } as DuplicateContentAnalysisState);
      }
      if (patch && Object.prototype.hasOwnProperty.call(patch, 'imageAnalysis')) {
        setImageAnalysis((prev) => patch.imageAnalysis === undefined
          ? undefined
          : { ...(prev || ({} as DuplicateImageAnalysisState)), ...patch.imageAnalysis } as DuplicateImageAnalysisState);
      }
      if (patch && Object.prototype.hasOwnProperty.call(patch, 'analysisTask')) setAnalysisTask(patch.analysisTask);
    });
    window.yibiao?.tasks?.getActiveTasks().catch((error) => {
      console.warn('获取标书查重后台任务状态失败', error);
    });
    return () => unsubscribe?.();
  }, []);

  const currentAnalysisSignature = useMemo(() => {
    const files: LocalFileSelection[] = [...tenderFiles, ...bidFiles];
    return createDuplicateCheckSignature(files);
  }, [bidFiles, tenderFiles]);
  const hasExportableCurrentResult = hasExportableDuplicateResults({
    metadataAnalysis,
    outlineAnalysis,
    contentAnalysis,
    imageAnalysis,
    signature: currentAnalysisSignature,
  });

  useEffect(() => {
    currentAnalysisSignatureRef.current = currentAnalysisSignature;
  }, [currentAnalysisSignature]);

  const startDuplicateAnalysis = (force = false) => {
    if (!bidFiles.length) {
      showToast('请先上传至少一份投标文件', 'info');
      return;
    }
    if (force) {
      startedMetadataSignatureRef.current = null;
    }
    startedMetadataSignatureRef.current = currentAnalysisSignature;
    setStartingAnalysis(true);
    void window.yibiao?.tasks?.startDuplicateAnalysis({ tenderFile: tenderFiles[0] || null, tenderFiles, bidFiles, force })
      .then(() => {
        showToast(force ? '标书查重重新分析任务已在后台启动' : '标书查重分析任务已在后台启动', 'success');
      })
      .catch((error) => {
        setStartingAnalysis(false);
        const message = error instanceof Error ? error.message : '启动元数据分析失败';
        if (isLibreOfficeRequiredMessage(message)) {
          showDocumentParseNotice(message);
          return;
        }
        showToast(message, 'error');
      });
  };

  // 主动取消当前运行中的标书查重任务，并同步落库后的终态。
  const cancelDuplicateAnalysis = () => {
    if (cancelingAnalysis) return;
    setCancelingAnalysis(true);
    void window.yibiao?.tasks?.cancelDuplicateAnalysis()
      .then((state) => {
        if (state) applyDuplicateCheckState(state);
        setStartingAnalysis(false);
        startedMetadataSignatureRef.current = currentAnalysisSignature;
        showToast(state?.analysisTask?.status === 'success' ? '标书查重分析已完成' : '已取消标书查重分析', 'info');
      })
      .catch((error) => {
        showToast(error instanceof Error ? error.message : '取消标书查重分析失败', 'error');
      })
      .finally(() => {
        setCancelingAnalysis(false);
      });
  };

  useEffect(() => {
    if (!analyticsReady || step !== 'analysis' || !bidFiles.length) return;
    if (isAnalysisRunning || cancelingAnalysis || resetting) return;
    const hasCurrentTaskTerminalState = analysisTask?.payload_signature === currentAnalysisSignature
      && (analysisTask.status === 'success' || analysisTask.status === 'error');
    const hasCurrentSectionTerminalError = [metadataAnalysis, outlineAnalysis, contentAnalysis, imageAnalysis]
      .some((item) => item?.signature === currentAnalysisSignature && item.status === 'error');
    const hasAllCurrentSectionsSuccess = [metadataAnalysis, outlineAnalysis, contentAnalysis, imageAnalysis]
      .every((item) => item?.signature === currentAnalysisSignature && item.status === 'success');
    if (hasCurrentTaskTerminalState || hasCurrentSectionTerminalError || hasAllCurrentSectionsSuccess) return;
    if (startedMetadataSignatureRef.current === currentAnalysisSignature) return;
    startDuplicateAnalysis(false);
  }, [analysisTask?.payload_signature, analysisTask?.status, analyticsReady, bidFiles, cancelingAnalysis, contentAnalysis, currentAnalysisSignature, imageAnalysis, isAnalysisRunning, metadataAnalysis, outlineAnalysis, resetting, showToast, step, tenderFiles]);

  const selectFiles = async (multiple: boolean, title: string, filePaths?: string[]) => {
    const selector = window.yibiao?.file?.selectDuplicateCheckFiles;
    if (typeof selector !== 'function') {
      throw new Error('文件选择接口尚未加载，请重启应用后重试');
    }
    return selector({ multiple, title, filePaths });
  };

  const resolveDroppedFilePaths = (files: FileList) =>
    Array.from(files).map((file) => window.yibiao?.file.getPathForFile(file) || '').filter(Boolean);

  const persistSelectedFiles = async (nextTenderFiles: LocalFileSelection[], nextBidFiles: LocalFileSelection[], nextStep: DuplicateCheckStep = step) => {
    const saver = window.yibiao?.duplicateCheck?.saveFiles;
    if (typeof saver !== 'function') {
      throw new Error('标书查重缓存接口尚未加载，请重启应用后重试');
    }
    await saver({ tenderFile: nextTenderFiles[0] || null, tenderFiles: nextTenderFiles, bidFiles: nextBidFiles, step: nextStep, activeAnalysisTab });
    const state = await window.yibiao.duplicateCheck.loadState();
    applyDuplicateCheckState(state);
    setStartingAnalysis(false);
    startedMetadataSignatureRef.current = null;
    return state;
  };

  const uploadTenderFile = async (filePaths?: string[]) => {
    if (isAnalysisRunning) {
      showToast('标书查重分析正在运行，请完成后再调整文件', 'info');
      return;
    }
    try {
      setBusy('tender');
      const result = await selectFiles(true, '选择招标文件', filePaths);
      if (!result?.success || !result.files?.length) {
        const message = result?.message || '未选择招标文件';
        if (isLibreOfficeRequiredMessage(message)) {
          showDocumentParseNotice(message);
          return;
        }
        showToast(message, message === '已取消选择' ? 'info' : 'error');
        return;
      }
      const exists = new Set(tenderFiles.map((file) => file.file_path));
      const nextFiles = result.files.filter((file) => !exists.has(file.file_path));
      if (nextFiles.length < result.files.length) {
        showToast('已跳过重复选择的招标文件', 'info');
      }
      if (nextFiles.length > 0) {
        await persistSelectedFiles([...tenderFiles, ...nextFiles], bidFiles);
        showToast(`已加入 ${nextFiles.length} 份招标文件，暂不执行解析`, 'success');
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : '选择招标文件失败';
      if (isLibreOfficeRequiredMessage(message)) {
        showDocumentParseNotice(message);
        return;
      }
      showToast(message, 'error');
    } finally {
      setBusy(null);
    }
  };

  const uploadBidFiles = async (filePaths?: string[]) => {
    if (isAnalysisRunning) {
      showToast('标书查重分析正在运行，请完成后再调整文件', 'info');
      return;
    }
    try {
      setBusy('bid');
      const result = await selectFiles(true, '选择投标文件', filePaths);
      if (!result?.success || !result.files?.length) {
        const message = result?.message || '未选择投标文件';
        if (isLibreOfficeRequiredMessage(message)) {
          showDocumentParseNotice(message);
          return;
        }
        showToast(message, message === '已取消选择' ? 'info' : 'error');
        return;
      }

      const exists = new Set(bidFiles.map((file) => file.file_path));
      const nextFiles = result.files.filter((file) => !exists.has(file.file_path));
      if (nextFiles.length < result.files.length) {
        showToast('已跳过重复选择的投标文件', 'info');
      }
      if (nextFiles.length > 0) {
        await persistSelectedFiles(tenderFiles, [...bidFiles, ...nextFiles]);
        showToast('投标文件已加入，暂不执行解析', 'success');
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : '选择投标文件失败';
      if (isLibreOfficeRequiredMessage(message)) {
        showDocumentParseNotice(message);
        return;
      }
      showToast(message, 'error');
    } finally {
      setBusy(null);
    }
  };

  async function exportDuplicateResultsExcel() {
    if (!window.yibiao?.duplicateCheck?.exportExcel) {
      showToast('标书查重结果导出接口尚未加载，请重启应用后重试', 'error');
      return;
    }
    setExportingExcel(true);
    try {
      const result = await window.yibiao.duplicateCheck.exportExcel({ signature: currentAnalysisSignature });
      if (result.canceled) return;
      if (!result.success || !result.path) {
        showToast(result.message || '标书查重结果导出失败', 'error');
        return;
      }
      setExportedExcelPath(result.path);
      showToast(result.message || '标书查重结果已导出', 'success');
    } catch (error) {
      showToast(error instanceof Error ? error.message : '标书查重结果导出失败', 'error');
    } finally {
      setExportingExcel(false);
    }
  }

  async function openExportedExcelFile() {
    if (!exportedExcelPath) return;
    try {
      await window.yibiao.export.openFile(exportedExcelPath);
      setExportedExcelPath('');
    } catch (error) {
      showToast(error instanceof Error ? error.message : '打开 Excel 文件失败', 'error');
    }
  }

  // 重置标书查重流程；若查重正在运行，主进程会先取消工作进程再清空缓存。
  const resetFiles = () => {
    if (resetting) return;
    setResetting(true);
    void window.yibiao?.duplicateCheck.clear()
      .then(() => {
        applyDuplicateCheckState({
          tenderFile: null,
          tenderFiles: [],
          bidFiles: [],
          step: 'upload',
          activeAnalysisTab: defaultAnalysisTab,
        });
        setStartingAnalysis(false);
        setCancelingAnalysis(false);
        startedMetadataSignatureRef.current = null;
        showToast('已重置上传列表', 'success');
      })
      .catch((error) => {
        showToast(error instanceof Error ? error.message : '清空标书查重缓存失败', 'error');
      })
      .finally(() => {
        setResetting(false);
      });
  };

  const switchStep = (nextStep: DuplicateCheckStep) => {
    setStep(nextStep);
  };

  const goToOffset = (offset: number) => {
    const nextStep = steps[activeIndex + offset];
    if (!nextStep) return;
    switchStep(nextStep);
  };

  const toolbarGroups: FloatingToolbarGroup[] = [
    ...(step === 'analysis' ? [{
      id: 'duplicate-check-export',
      actions: [{
        id: 'export-excel',
        label: exportingExcel ? '导出中...' : '导出 Excel',
        icon: <ToolbarDocumentIcon />,
        variant: 'success' as const,
        disabled: isAnalysisRunning || exportingExcel || !hasExportableCurrentResult,
        tooltip: isAnalysisRunning
          ? '请等待当前查重任务结束后再导出'
          : !hasExportableCurrentResult
            ? '没有当前文件集合对应的可导出结果'
            : '导出当前元数据、目录、正文和图片查重结果',
        onClick: () => { void exportDuplicateResultsExcel(); },
      }],
    }] : []),
    {
      id: 'duplicate-check-reset',
      actions: [
        {
          id: 'reset',
          label: resetting ? '重置中...' : '重置',
          variant: 'danger',
          disabled: resetting || cancelingAnalysis,
          tooltip: '清空当前标书查重流程',
          onClick: resetFiles,
        },
        {
          id: 'home',
          label: '首页',
          variant: step === 'upload' ? 'primary' : 'secondary',
          tooltip: '回到选择标书',
          onClick: () => switchStep('upload'),
        },
      ],
    },
    {
      id: 'duplicate-check-navigation',
      actions: [
        {
          id: 'previous-step',
          label: '上一步',
          icon: <ToolbarArrowLeftIcon />,
          disabled: activeIndex <= 0,
          tooltip: activeIndex <= 0 ? '当前已经是第一步' : `返回${stepLabels[steps[activeIndex - 1]]}`,
          onClick: () => goToOffset(-1),
        },
        {
          id: 'next-step',
          label: '下一步',
          icon: <ToolbarArrowRightIcon />,
          variant: 'primary',
          disabled: isNextDisabled,
          tooltip: nextTooltip,
          onClick: () => goToOffset(1),
        },
      ],
    },
  ];

  return (
    <div className="duplicate-check-page">
      {step === 'upload' ? (
        <>
          <UploadBoard
            kicker="STEP 01"
            title="选择标书"
            aside={(
              <div className="duplicate-upload-summary">
                <span>{tenderFiles.length ? `${tenderFiles.length} 份招标文件` : '未上传招标文件'}</span>
                <strong>{bidFiles.length} 份投标文件</strong>
                <small>{formatFileSize(totalSize)}</small>
              </div>
            )}
          >
            <UploadRow
              index="01"
              title="招标文件"
              note="可选，可多份"
              onDropFiles={(files) => {
                const paths = resolveDroppedFilePaths(files);
                if (paths.length) void uploadTenderFile(paths);
              }}
              dropDisabled={busy !== null || isAnalysisRunning}
              actions={(
                <button type="button" className="primary-action" onClick={() => void uploadTenderFile()} disabled={busy !== null || isAnalysisRunning}>
                  {busy === 'tender' ? '选择中...' : tenderFiles.length ? '继续上传' : '上传'}
                </button>
              )}
            >
              {tenderFiles.length ? (
                <div className="duplicate-file-list">
                  {tenderFiles.map((file, index) => (
                    <button
                      key={file.file_path}
                      type="button"
                      className={`duplicate-document-tab${activeTenderFileId === file.id ? ' is-active' : ''}`}
                      onClick={() => setActiveTenderFileId(file.id)}
                    >
                      <span>{`招标文件${index + 1}`}</span>
                      <strong>{file.file_name}</strong>
                    </button>
                  ))}
                  {tenderFiles.map((file) => (
                    <FilePill key={`pill-${file.file_path}`} file={file} disabled={isAnalysisRunning} onRemove={() => {
                      void persistSelectedFiles(tenderFiles.filter((item) => item.file_path !== file.file_path), bidFiles)
                        .catch((error) => showToast(error instanceof Error ? error.message : '移除招标文件失败', 'error'));
                    }} />
                  ))}
                </div>
              ) : (
                <UploadEmpty title="等待招标文件" hint="可选。上传后，多份投标文件引用招标文件中的内容不计入重复。">
                  <button type="button" className="text-button" onClick={() => void uploadTenderFile()} disabled={busy !== null || isAnalysisRunning}>选择招标文件</button>
                </UploadEmpty>
              )}
            </UploadRow>

            <UploadRow
              index="02"
              title="投标文件"
              note="必选，可多份"
              onDropFiles={(files) => {
                const paths = resolveDroppedFilePaths(files);
                if (paths.length) void uploadBidFiles(paths);
              }}
              dropDisabled={busy !== null || isAnalysisRunning}
              actions={(
                <button type="button" className="primary-action" onClick={() => void uploadBidFiles()} disabled={busy !== null || isAnalysisRunning}>
                  {busy === 'bid' ? '选择中...' : '上传'}
                </button>
              )}
            >
              {bidFiles.length ? (
                <div className="duplicate-file-list">
                  {bidFiles.map((file) => (
                    <FilePill key={file.file_path} file={file} disabled={isAnalysisRunning} onRemove={() => {
                      void persistSelectedFiles(tenderFiles, bidFiles.filter((item) => item.file_path !== file.file_path))
                        .catch((error) => showToast(error instanceof Error ? error.message : '移除投标文件失败', 'error'));
                    }} />
                  ))}
                </div>
              ) : (
                <UploadEmpty title="等待投标文件" hint="至少上传两份投标文件，用于互相比对重复内容。">
                  <button type="button" className="text-button" onClick={() => void uploadBidFiles()} disabled={busy !== null || isAnalysisRunning}>选择投标文件</button>
                </UploadEmpty>
              )}
            </UploadRow>
          </UploadBoard>

          <section className="duplicate-guide-panel">
            <div className="duplicate-guide-head">
              <div>
                <strong>多维度筛查重复项</strong>
              </div>
            </div>

            <div className="duplicate-dimension-grid">
              {dimensions.map((item) => (
                <article key={item.title}>
                  <strong>{item.title}</strong>
                  <p>{item.text}</p>
                </article>
              ))}
            </div>

            <ul className="duplicate-guide-list">
              {guideItems.map((item) => <li key={item}>{item}</li>)}
            </ul>
          </section>
        </>
      ) : (
        <DuplicateAnalysisPane activeTab={activeAnalysisTab} onTabChange={setActiveAnalysisTab} metadataAnalysis={metadataAnalysis} outlineAnalysis={outlineAnalysis} contentAnalysis={contentAnalysis} imageAnalysis={imageAnalysis} bidFiles={bidFiles} startingAnalysis={startingAnalysis || analysisTask?.status === 'running'} cancelingAnalysis={cancelingAnalysis} onRerun={() => startDuplicateAnalysis(true)} onCancel={cancelDuplicateAnalysis} />
      )}

      <AppDialog
        open={Boolean(exportedExcelPath)}
        onOpenChange={(open) => !open && setExportedExcelPath('')}
        kicker="导出完成"
        title="标书查重结果已导出"
        description={exportedExcelPath ? `文件已保存到：${exportedExcelPath}` : undefined}
        actions={(
          <>
            <button type="button" className="secondary-action" onClick={() => setExportedExcelPath('')}>稍后打开</button>
            <button type="button" className="primary-action" onClick={() => { void openExportedExcelFile(); }}>打开文件</button>
          </>
        )}
      />

      <FloatingToolbar groups={toolbarGroups} label="标书查重工具条" />
    </div>
  );
}

export default DuplicateCheckPage;
