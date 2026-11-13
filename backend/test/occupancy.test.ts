// Cálculo de ocupação por área (função pura; não usa banco).
// Execução: node --import tsx --test test/occupancy.test.ts
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { cameraHealth, groupCameras, loadAreaConfig, runOccupancy, saveAreaConfig, type TimelineItem } from '../src/services/occupancy.js';

const t = (minute: number) => new Date(Date.UTC(2026, 10, 12, 12, minute));
const entry = (m: number): TimelineItem => ({ at: t(m), kind: 'ENTRY' });
const exit = (m: number): TimelineItem => ({ at: t(m), kind: 'EXIT' });

describe('runOccupancy', () => {
  it('ocupação inicial + entradas − saídas', () => {
    const run = runOccupancy(10, [entry(1), entry(2), exit(3), entry(4)]);
    assert.equal(run.value, 12);
    assert.equal(run.entries, 3);
    assert.equal(run.exits, 1);
    assert.equal(run.ignoredExits, 0);
  });

  it('ordena por horário mesmo se as passagens chegarem fora de ordem (fila da IA)', () => {
    const run = runOccupancy(0, [exit(5), entry(1), entry(2)]);
    assert.equal(run.value, 1);
    assert.equal(run.peak, 2);
    assert.equal(run.peakAt?.getTime(), t(2).getTime());
  });

  it('saída com a área vazia não deixa a ocupação "devendo" pessoas', () => {
    // Antes: max(0, 0 + 2 − 3) = 0, embora 2 pessoas tenham entrado depois.
    const run = runOccupancy(0, [exit(1), exit(2), exit(3), entry(4), entry(5)]);
    assert.equal(run.value, 2);
    assert.equal(run.ignoredExits, 3);
  });

  it('correção manual redefine o valor a partir daquele instante', () => {
    const run = runOccupancy(0, [entry(1), entry(2), { at: t(3), kind: 'SET', value: 40 }, exit(4), entry(5)]);
    assert.equal(run.value, 40);
    assert.equal(run.lastSetAt?.getTime(), t(3).getTime());
    assert.equal(run.peak, 40);
  });

  it('ajustes de evento somam ao valor', () => {
    const run = runOccupancy(5, [entry(1), { at: t(2), kind: 'ADJUST', delta: -3 }]);
    assert.equal(run.value, 3);
  });

  it('o mesmo histórico gera sempre o mesmo resultado (reinício não perde nada)', () => {
    const items = [entry(1), entry(2), exit(3), entry(4), exit(5), exit(6), exit(7)];
    assert.deepEqual(runOccupancy(3, items), runOccupancy(3, [...items].reverse()));
  });
});

describe('groupCameras', () => {
  const cams = [
    { id: 'gate', name: 'Portão', enabled: true, status: 'ONLINE' },
    { id: 'lib', name: 'Biblioteca', enabled: true, status: 'ONLINE' },
    { id: 'lib2', name: 'Biblioteca 2', enabled: true, status: 'OFFLINE' },
    { id: 'hall', name: 'Corredor', enabled: true, status: 'ONLINE' },
    { id: 'off', name: 'Desligada', enabled: false, status: 'OFFLINE' },
  ];
  it('separa portões do local, áreas internas e câmeras sem papel', () => {
    const groups = groupCameras(cams, {
      version: 1,
      setPoints: [],
      cameras: { gate: { role: 'site' }, lib: { role: 'area', area: 'Biblioteca' }, lib2: { role: 'area', area: ' Biblioteca ' }, hall: { role: 'none' } },
    });
    assert.deepEqual(groups.site, ['gate']);
    assert.deepEqual(groups.areas.get('Biblioteca'), ['lib', 'lib2']);
    assert.deepEqual(groups.unassigned, ['hall', 'off']);
  });

  it('conta câmeras ativas e com problema, sem contar as desligadas', () => {
    const health = cameraHealth(cams);
    assert.equal(health.active, 3);
    assert.equal(health.total, 4);
    assert.equal(health.disabled, 1);
    assert.deepEqual(health.problems.map((p) => p.id), ['lib2']);
  });
});

describe('arquivo de configuração', () => {
  it('grava e relê sem perder correções anteriores', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'occ-'));
    const file = path.join(dir, 'occupancy_areas.json');
    assert.deepEqual(loadAreaConfig(file).cameras, {});
    const cfg = loadAreaConfig(file);
    cfg.cameras.gate = { role: 'site' };
    cfg.setPoints.push({ area: '__site__', at: t(1).toISOString(), value: 7, reason: 'contagem manual' });
    saveAreaConfig(cfg, file);
    const again = loadAreaConfig(file);
    assert.equal(again.cameras.gate.role, 'site');
    assert.equal(again.setPoints.length, 1);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
