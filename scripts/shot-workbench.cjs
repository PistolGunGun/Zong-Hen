/**
 * 工作台截图工具（仅本地验证用）：
 * 用 Electron 打开指定 URL，等待渲染稳定后整窗截图。
 *
 * 用法: electron.exe scripts/shot-workbench.cjs <url> <out.png> [width] [height]
 */
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');

const url = process.argv[2];
const out = process.argv[3];
const width = Number(process.argv[4] || 1440);
const height = Number(process.argv[5] || 900);

app.disableHardwareAcceleration();

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width,
    height,
    show: true,
    backgroundColor: '#ffffff',
    webPreferences: { contextIsolation: true, nodeIntegration: false },
  });
  try {
    await win.loadURL(url);
    await new Promise((r) => setTimeout(r, 3000));
    const image = await win.webContents.capturePage();
    fs.writeFileSync(out, image.toPNG());
    const size = image.getSize();
    console.log(`SHOT_OK ${out} ${size.width}x${size.height}`);
  } catch (err) {
    console.log(`SHOT_FAIL ${err.message}`);
    process.exitCode = 1;
  } finally {
    app.quit();
  }
});
