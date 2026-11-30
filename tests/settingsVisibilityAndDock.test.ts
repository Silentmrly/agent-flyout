import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AppDatabase, DEFAULT_SETTINGS, normalizeAppSettings } from '../src/main/storage/db';
import { getVisibleAgentIds } from '../src/shared/quotaRings';

const tmpDirs: string[] = [];
const openDbs: AppDatabase[] = [];

afterEach(() => {
  while (openDbs.length > 0) {
    openDbs.pop()!.close();
  }
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('AppSettings agent visibility and edge auto-dock', () => {
  it('migrates legacy showDshBadge into enabledAgents and defaults edgeDockEnabled to true', () => {
    const migrated = normalizeAppSettings({ showDshBadge: true } as Partial<typeof DEFAULT_SETTINGS>);
    expect(migrated.edgeDockEnabled).toBe(true);
    expect(migrated.showDshBadge).toBe(true);
    expect(migrated.enabledAgents).toEqual({
      claude: true,
      codex: true,
      antigravity: true,
      dsh: true
    });
    expect(getVisibleAgentIds(migrated)).toEqual(['claude', 'codex', 'antigravity', 'dsh']);
  });

  it('persists individual agent toggles and edgeDockEnabled across DB reloads', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-settings-test-'));
    tmpDirs.push(dir);

    const db1 = new AppDatabase(dir);
    openDbs.push(db1);
    db1.updateSettings({
      edgeDockEnabled: false,
      enabledAgents: {
        claude: false,
        codex: false,
        antigravity: true,
        dsh: false
      }
    });
    db1.close();

    const db2 = new AppDatabase(dir);
    openDbs.push(db2);
    const loaded = db2.getSettings();
    expect(loaded.edgeDockEnabled).toBe(false);
    expect(loaded.showDshBadge).toBe(false);
    expect(getVisibleAgentIds(loaded)).toEqual(['antigravity']);
  });

  it('prevents disabling every agent and keeps showDshBadge synced with enabledAgents.dsh', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-settings-guard-'));
    tmpDirs.push(dir);

    const db = new AppDatabase(dir);
    openDbs.push(db);
    db.updateSettings({
      enabledAgents: {
        claude: false,
        codex: true,
        antigravity: false,
        dsh: true
      }
    });
    expect(db.getSettings().showDshBadge).toBe(true);
    expect(getVisibleAgentIds(db.getSettings())).toEqual(['codex', 'dsh']);

    // Disabling all 4 must fall back to previous valid selection rather than returning empty
    db.updateSettings({
      enabledAgents: {
        claude: false,
        codex: false,
        antigravity: false,
        dsh: false
      }
    });
    expect(getVisibleAgentIds(db.getSettings())).toEqual(['codex', 'dsh']);
  });
});
