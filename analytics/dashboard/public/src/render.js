import { appState, state } from './state.js';

export function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}

export function formatNumber(value) {
  return Number(value || 0).toLocaleString('zh-CN');
}

export function formatPercent(value) {
  return `${(Number(value || 0) * 100).toFixed(1)}%`;
}

export function setStatus(type, text) {
  state.statusDot.className = type === 'ok' ? 'dot ok' : type === 'error' ? 'dot error' : 'dot';
  state.statusText.textContent = text;
}

export function setError(message) {
  state.errorBox.style.display = message ? 'block' : 'none';
  state.errorBox.textContent = message || '';
}

export function renderTable(target, rows, columns, emptyText) {
  if (!rows || rows.length === 0) {
    target.innerHTML = `<div class="empty">${escapeHtml(emptyText)}</div>`;
    return;
  }

  const head = columns.map((column) => `<th>${escapeHtml(column.label)}</th>`).join('');
  const body = rows.map((row) => {
    const cells = columns.map((column) => {
      const value = row[column.key] == null || row[column.key] === '' ? '-' : row[column.key];
      const content = column.html ? value : column.code ? `<code>${escapeHtml(value)}</code>` : escapeHtml(value);
      return `<td>${content}</td>`;
    }).join('');
    return `<tr>${cells}</tr>`;
  }).join('');

  target.innerHTML = `<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
}

export function updateLatestPager() {
  const totalPages = Math.max(1, Math.ceil(appState.latestTotal / appState.latestPageSize));
  state.latestPageInfo.textContent = `第 ${appState.latestPage} / ${totalPages} 页，共 ${formatNumber(appState.latestTotal)} 条`;
  state.latestPageInput.value = String(appState.latestPage);
  state.latestPageInput.max = String(totalPages);
  state.prevLatestPage.disabled = appState.latestPage <= 1;
  state.nextLatestPage.disabled = appState.latestPage >= totalPages;
}

export function updateIpPager() {
  const totalPages = Math.max(1, Math.ceil(appState.ipTotal / appState.ipPageSize));
  state.ipPageInfo.textContent = `第 ${appState.ipPage} / ${totalPages} 页，共 ${formatNumber(appState.ipTotal)} 条`;
  state.ipPageInput.value = String(appState.ipPage);
  state.ipPageInput.max = String(totalPages);
  state.prevIpPage.disabled = appState.ipPage <= 1;
  state.nextIpPage.disabled = appState.ipPage >= totalPages;
}

// 同步客户端统计分页控件。
export function updateClientsPager() {
  const totalPages = Math.max(1, Math.ceil(appState.clientsTotal / appState.clientsPageSize));
  state.clientsPageInfo.textContent = `第 ${appState.clientsPage} / ${totalPages} 页，共 ${formatNumber(appState.clientsTotal)} 条`;
  state.clientsPageInput.value = String(appState.clientsPage);
  state.clientsPageInput.max = String(totalPages);
  state.prevClientsPage.disabled = appState.clientsPage <= 1;
  state.nextClientsPage.disabled = appState.clientsPage >= totalPages;
}

export function setNoticeStatus(message, type = '') {
  state.noticeStatus.className = type ? `notice-status ${type}` : 'notice-status';
  state.noticeStatus.textContent = message || '';
}

// 打开右侧表单抽屉并更新标题。
export function openFormDrawer(dialog, titleElement, title) {
  if (titleElement && title) titleElement.textContent = title;
  if (!dialog.open) dialog.showModal();
}

// 关闭右侧表单抽屉。
export function closeFormDrawer(dialog) {
  if (dialog.open) dialog.close();
}

// 绑定抽屉的关闭按钮、遮罩点击和原生关闭回调。
export function bindFormDrawer(dialog, closeButton, onClose) {
  if (closeButton) {
    closeButton.addEventListener('click', () => closeFormDrawer(dialog));
  }
  dialog.addEventListener('click', (event) => {
    if (event.target === dialog) closeFormDrawer(dialog);
  });
  if (onClose) {
    dialog.addEventListener('close', () => onClose());
  }
}

// 创建通用前端列表分页器，默认每页 10 条。
export function createListPager(container, { pageSize = 10, onChange }) {
  let page = 1;
  let totalPages = 1;

  container.hidden = true;
  container.innerHTML = `
    <div class="pager">
      <button type="button" class="secondary-button" data-pager-prev>上一页</button>
      <input type="number" min="1" step="1" value="1" aria-label="页码" data-pager-input />
      <button type="button" class="secondary-button" data-pager-jump>跳转</button>
      <button type="button" class="secondary-button" data-pager-next>下一页</button>
      <span data-pager-info>第 1 / 1 页，共 0 条</span>
    </div>
  `;

  const prevButton = container.querySelector('[data-pager-prev]');
  const nextButton = container.querySelector('[data-pager-next]');
  const pageInput = container.querySelector('[data-pager-input]');
  const jumpButton = container.querySelector('[data-pager-jump]');
  const pageInfo = container.querySelector('[data-pager-info]');

  const jumpToInput = () => {
    const raw = Number(pageInput.value);
    if (!Number.isFinite(raw)) {
      pageInput.value = String(page);
      return;
    }
    const target = Math.min(Math.max(1, Math.floor(raw)), totalPages);
    if (target === page) {
      pageInput.value = String(page);
      return;
    }
    page = target;
    onChange();
  };

  prevButton.addEventListener('click', () => {
    if (page <= 1) return;
    page -= 1;
    onChange();
  });

  nextButton.addEventListener('click', () => {
    if (page >= totalPages) return;
    page += 1;
    onChange();
  });

  jumpButton.addEventListener('click', jumpToInput);
  pageInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      jumpToInput();
    }
  });

  return {
    reset() {
      page = 1;
    },
    paginate(items) {
      const list = Array.isArray(items) ? items : [];
      const total = list.length;
      if (!total) {
        page = 1;
        totalPages = 1;
        container.hidden = true;
        return [];
      }
      totalPages = Math.max(1, Math.ceil(total / pageSize));
      if (page > totalPages) page = totalPages;
      container.hidden = false;
      pageInfo.textContent = `第 ${page} / ${totalPages} 页，共 ${formatNumber(total)} 条`;
      pageInput.value = String(page);
      pageInput.max = String(totalPages);
      prevButton.disabled = page <= 1;
      nextButton.disabled = page >= totalPages;
      const start = (page - 1) * pageSize;
      return list.slice(start, start + pageSize);
    },
  };
}
