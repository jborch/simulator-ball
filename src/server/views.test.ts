import { describe, expect, it } from 'vitest';
import { type ViewRecord, type ViewReport, ViewLog } from './views';

const at = (s: number) => new Date(Date.UTC(2026, 11, 5, 20, 0, s)).toISOString();
const hose = (box: ViewReport['box'], visible = 1): ViewReport => ({ ref: 'incident-4', kind: 'looseHose', station: 'EM40', moves: false, box, visible });

describe('the incident log’s view lines', () => {
  it('says where it shows when it first does, and again only when that changes enough', () => {
    const lines: ViewRecord[] = [];
    const views = new ViewLog((r) => lines.push(r));
    views.report('housing', at(0), [hose(null)]);
    expect(lines).toEqual([]); // never seen: nothing to say
    views.report('housing', at(2), [hose([0.5, 0.2, 0.1, 0.1], 0.8)]);
    views.report('housing', at(4), [hose([0.51, 0.21, 0.1, 0.1], 0.75)]); // much the same
    views.report('cartridge', at(4), [hose([0.1, 0.3, 0.05, 0.05], 0.3)]);
    views.report('housing', at(6), [hose([0.5, 0.2, 0.1, 0.2], 0.8)]); // grown
    views.report('cartridge', at(8), [hose(null)]); // gone from that camera
    expect(lines).toEqual([
      { event: 'view', time: at(2), id: 4, kind: 'looseHose', station: 'EM40', views: { housing: { box: [0.5, 0.2, 0.1, 0.1], visible: 0.8 } } },
      { event: 'view', time: at(4), id: 4, kind: 'looseHose', station: 'EM40', views: { housing: { box: [0.5, 0.2, 0.1, 0.1], visible: 0.8 }, cartridge: { box: [0.1, 0.3, 0.05, 0.05], visible: 0.3 } } },
      { event: 'view', time: at(6), id: 4, kind: 'looseHose', station: 'EM40', views: { housing: { box: [0.5, 0.2, 0.1, 0.2], visible: 0.8 }, cartridge: { box: [0.1, 0.3, 0.05, 0.05], visible: 0.3 } } },
      { event: 'view', time: at(8), id: 4, kind: 'looseHose', station: 'EM40', views: { housing: { box: [0.5, 0.2, 0.1, 0.2], visible: 0.8 } } },
    ]);
  });

  it('what goes round with the movers: when it comes into view, then at most every 30 s; oddities are marked harmless', () => {
    const lines: ViewRecord[] = [];
    const views = new ViewLog((r) => lines.push(r));
    const pen = (box: ViewReport['box']): ViewReport => ({ ref: 'incident-9', kind: 'tiltedPen', station: 'EM11', moves: true, box, visible: 1 });
    for (let s = 0; s <= 40; s += 2) views.report('infeed', at(s), [pen([0.01 * s, 0.8, 0.05, 0.1])]);
    expect(lines.map((l) => l.time)).toEqual([at(0), at(30)]);
    views.report('infeed', at(42), [{ ref: 'oddity-2', kind: 'smudge', station: 'EM11', moves: false, box: [0.7, 0.1, 0.1, 0.1], visible: 1 }]);
    expect(lines[2]).toMatchObject({ id: 2, harmless: true, kind: 'smudge' });
  });

  it('leaves out a camera that has stopped reporting it, and anything that isn’t an incident or an oddity', () => {
    const lines: ViewRecord[] = [];
    const views = new ViewLog((r) => lines.push(r));
    views.report('housing', at(0), [hose([0.5, 0.2, 0.1, 0.1])]);
    views.report('cartridge', at(20), [hose([0.1, 0.3, 0.05, 0.05])]);
    expect(lines[1].views).toEqual({ cartridge: { box: [0.1, 0.3, 0.05, 0.05], visible: 1 } });
    for (const ref of ['incident-', 'incident-0', 'oddity-4-extra', 'mover-3', 'incident-1x']) views.report('housing', at(22), [{ ...hose([0.5, 0.2, 0.1, 0.1]), ref }]);
    views.report('housing', 'not a time', [{ ...hose([0.5, 0.2, 0.1, 0.1]), ref: 'incident-7' }]);
    expect(lines).toHaveLength(2);
  });
});
