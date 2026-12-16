import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { parse } from 'yaml';

const deploy = new URL('../../../../deploy/', import.meta.url);
const compose = parse(readFileSync(new URL('compose.yml', deploy), 'utf8'), {
  merge: true,
});

test('the eval service is a tools-profile one-off on backend and ai_egress only', () => {
  const service = compose.services.eval;
  expect(service).toMatchObject({
    profiles: ['tools'],
    restart: 'no',
    image: `\${TEAMHUB_EVAL_IMAGE:-teamhub-eval:local}`,
    build: {
      context: '..',
      dockerfile: 'deploy/Dockerfile.api',
      target: 'eval',
    },
  });
  expect(service.networks).toEqual(['backend', 'ai_egress']);
  expect(service).not.toHaveProperty('ports');
  expect(service.environment).toEqual(compose.services.worker.environment);
  expect(service.volumes).toEqual([
    {
      type: 'bind',
      source: `\${TEAMHUB_EVAL_CASES_DIR:-../data/evals/cases}`,
      target: '/app/data/evals-cases',
      read_only: true,
      bind: { create_host_path: false },
    },
    {
      type: 'bind',
      source: `\${TEAMHUB_EVAL_OUTPUT_DIR:-../data/evals/output}`,
      target: '/app/data/evals',
      bind: { create_host_path: false },
    },
  ]);
});

test('the cli service is a tools-profile one-off on backend only without a fixed address', () => {
  const { api, cli } = compose.services;
  expect(cli).toMatchObject({
    profiles: ['tools'],
    restart: 'no',
    image: api.image,
    volumes: api.volumes,
  });
  expect(cli.build).toEqual(api.build);
  expect(cli.networks).toEqual(['backend']);
  expect(cli.environment).toEqual(api.environment);
  expect(cli.environment.DATABASE_URL).toMatch(/^postgres:\/\/teamhub_app:/);
  expect(cli).not.toHaveProperty('ports');
});

test('the Docker build context excludes data directories after allowing eval sources', () => {
  const rules = readFileSync(new URL('../.dockerignore', deploy), 'utf8');
  expect(rules).toMatch(/^!apps\/api\/evals\/\*\*$[\s\S]*^\*\*\/data$/m);
});

test('the default Dockerfile target is still the runtime image without evals or test helpers', () => {
  const dockerfile = readFileSync(new URL('Dockerfile.api', deploy), 'utf8');
  const stages = dockerfile.split(/(?=^FROM\s)/im);
  expect(stages.at(-2)).toMatch(/^FROM build AS eval$/im);
  const runtime = stages.at(-1);
  expect(runtime).toMatch(/^FROM \$\{NODE_IMAGE\}$/im);
  expect(runtime).toMatch(/^CMD \["node", "src\/main\.js"\]$/m);
  expect(runtime).not.toMatch(/^COPY\b.*(?:--from=eval|\bevals\b|\btests\b)/im);
});
