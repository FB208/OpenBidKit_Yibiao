const { ipcMain } = require('electron');

function registerDuplicateCheckIpc({ duplicateCheckStore, taskService, checkResultExportService }) {
  ipcMain.handle('duplicate-check:load-state', () => duplicateCheckStore.loadDuplicateCheck());
  ipcMain.handle('duplicate-check:save-files', (_event, payload) => taskService.saveDuplicateCheckFiles(payload));
  ipcMain.handle('duplicate-check:save-ui-state', (_event, payload) => duplicateCheckStore.saveUiState(payload));
  ipcMain.handle('duplicate-check:update-state', (_event, partial) => duplicateCheckStore.updateDuplicateCheckWithoutReload(partial));
  ipcMain.handle('duplicate-check:export-excel', (_event, request) => checkResultExportService.exportDuplicateExcel(request));
  ipcMain.handle('duplicate-check:clear', () => taskService.resetDuplicateCheck());
}

module.exports = {
  registerDuplicateCheckIpc,
};
