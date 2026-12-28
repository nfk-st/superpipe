// Where `resume --goto` and `steer --to` may send a run without --approve, a jump at a time. No run, git or Paradev.
import assert from 'node:assert/strict';
import test from 'node:test';
import { checkTarget } from '../src/driver.ts';

const cfg = { stages: ['spec', 'approve-spec', 'tests', 'implement', 'approve-ship', 'ship'].map((id) => ({ id, human: id.startsWith('approve') })) };
const jump = (from, to, approve) => checkTarget({ current: from }, cfg, '--goto', to, approve);
const skips = (from, to, named) => assert.throws(() => jump(from, to), { message: new RegExp(`^--goto ${to} would skip ${named},`) });

test('past an approval later on, from a stage that is not one', () => { skips('tests', 'ship', 'approve-ship'); skips('spec', 'tests', 'approve-spec'); });
test('past the approval the run is waiting at', () => skips('approve-ship', 'ship', 'approve-ship'));
test('past two, naming both', () => skips('spec', 'ship', 'approve-spec and approve-ship'));
test('any of them with --approve', () => { jump('tests', 'ship', true); jump('spec', 'ship', true); });
test('to an approval itself, where the run waits', () => { jump('tests', 'approve-ship'); jump('spec', 'approve-spec'); });
test('ahead with no approval in between', () => jump('tests', 'implement'));
test('back, across approvals or not, and to the same stage', () => { jump('ship', 'spec'); jump('implement', 'tests'); jump('tests', 'tests'); });
test('nowhere the template lacks, --approve or not', () => {
  for (const to of ['nowhere', '']) for (const approve of [true, false]) assert.throws(() => jump('tests', to, approve), /^Error: --goto must be one of spec, approve-spec, /);
});
