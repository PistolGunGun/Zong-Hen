import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { loadConfig, readUserConfig, saveUserConfig } from '../src/config.js';

function mkWorkspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mo-config-'));
  fs.mkdirSync(path.join(dir, '.zonghen'), { recursive: true });
  return dir;
}

function writeConfig(workspace, obj, { bom = false } = {}) {
  const file = path.join(workspace, '.zonghen', 'config.json');
  const body = JSON.stringify(obj, null, 2);
  fs.writeFileSync(file, bom ? `\uFEFF${body}` : body, 'utf8');
  return file;
}

const preset = () => ({
  port: 7411,
  token: 'tok-x',
  assistant: { enabled: true },
  llm: { enabled: false, baseUrl: 'https://api.openai.com/v1', model: '' },
  gate: { blockOn: ['blocker'] },
  custom: { keepMe: 123 },
  ownerNote: 'keep-this-field',
});

test('saveUserConfig 保留文件内的其它字段', () => {
  const ws = mkWorkspace();
  const file = writeConfig(ws, preset());
  saveUserConfig(ws, { llm: { enabled: true, model: 'demo-model' } });
  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(after.ownerNote, 'keep-this-field');
  assert.equal(after.custom.keepMe, 123);
  assert.equal(after.port, 7411);
  assert.deepEqual(after.gate.blockOn, ['blocker']);
  assert.equal(after.llm.enabled, true);
  assert.equal(after.llm.model, 'demo-model');
  assert.equal(after.llm.baseUrl, 'https://api.openai.com/v1');
});

test('带 UTF-8 BOM 的 config.json 保存后不丢字段', () => {
  const ws = mkWorkspace();
  const file = writeConfig(ws, preset(), { bom: true });
  assert.equal(readUserConfig(ws).ownerNote, 'keep-this-field');
  saveUserConfig(ws, { assistant: { enabled: false } });
  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(after.assistant.enabled, false);
  assert.equal(after.ownerNote, 'keep-this-field');
  assert.equal(after.custom.keepMe, 123);
  assert.equal(after.llm.baseUrl, 'https://api.openai.com/v1');
});

test('带 BOM 时 loadConfig 仍能读到用户配置', () => {
  const ws = mkWorkspace();
  writeConfig(ws, { ...preset(), assistant: { enabled: false } }, { bom: true });
  const cfg = loadConfig(ws);
  assert.equal(cfg.assistant.enabled, false);
  assert.equal(cfg.llm.baseUrl, 'https://api.openai.com/v1');
});

test('配置文件损坏时保存仍能写入补丁', () => {
  const ws = mkWorkspace();
  const file = path.join(ws, '.zonghen', 'config.json');
  fs.writeFileSync(file, '{ not json', 'utf8');
  saveUserConfig(ws, { assistant: { enabled: false } });
  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(after.assistant.enabled, false);
});
