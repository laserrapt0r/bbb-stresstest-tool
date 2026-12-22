import assert from 'node:assert/strict';
import { test } from 'node:test';
import { jobManifest } from '../src/controller/backend.ts';
import { botGroups } from '../src/shared/plan.ts';
import { scenarioSchema } from '../src/shared/scenario.ts';

const scenario = scenarioSchema.parse({
  name: 'x', target: 't', roles: [{ name: 'a', fill: true }], load: { mode: 'fixed', usersPerMeeting: 5 },
  bot: { cpu: '2', memory: '3Gi', shmSize: '512Mi' },
});
const job = jobManifest(
  { type: 'kubernetes', namespace: 'ns', image: 'img', imagePullPolicy: 'Always', imagePullSecrets: ['p'], nodeSelector: {}, tolerations: [], runAsUser: 1001 },
  'http://ctl:8080',
  { id: 'r1', token: 't', scenario, maxSeconds: 100 },
  0,
  botGroups(scenario)[0]!,
);

test('Job meets the restricted pod security profile', () => {
  const pod = job.spec.template.spec;
  const container = pod.containers[0]!;
  assert.equal(pod.securityContext.runAsNonRoot, true);
  assert.equal(pod.securityContext.seccompProfile.type, 'RuntimeDefault');
  assert.equal(container.securityContext.allowPrivilegeEscalation, false);
  assert.deepEqual(container.securityContext.capabilities.drop, ['ALL']);
  assert.equal('hostNetwork' in pod, false);
  assert.equal(pod.volumes.every((v) => 'emptyDir' in v), true);
});

test('Requests equal limits, so throttling cannot look like a BBB problem', () => {
  const { resources } = job.spec.template.spec.containers[0]!;
  assert.deepEqual(resources.requests, resources.limits);
});

test('Job is guaranteed to end and cleans up', () => {
  assert.equal(job.spec.activeDeadlineSeconds, 100);
  assert.ok(job.spec.ttlSecondsAfterFinished > 0);
  assert.equal(job.spec.completions, 5);
});

test('Jobs of further sizes get their own name, size and group', () => {
  const size = { cpu: '1', memory: '768Mi', bots: 7 };
  const second = jobManifest(
    { type: 'kubernetes', namespace: 'ns', image: 'img', imagePullPolicy: 'Always', imagePullSecrets: [], nodeSelector: {}, tolerations: [], runAsUser: 1001 },
    'http://ctl:8080', { id: 'r1', token: 't', scenario, maxSeconds: 100 }, 1, size,
  );
  const container = second.spec.template.spec.containers[0]!;
  assert.deepEqual([job.metadata.name, second.metadata.name], ['bbb-stress-r1', 'bbb-stress-r1-1']);
  assert.equal(second.spec.completions, 7);
  assert.deepEqual(container.resources.limits, { cpu: '1', memory: '768Mi' });
  assert.equal(container.env.find((e) => e.name === 'BOT_GROUP')?.value, '1');
});
