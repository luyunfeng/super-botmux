import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';

const html = readFileSync(resolve(__dirname, '../../plugins/deck/src/web/index.html'), 'utf8');

describe('deck web page', () => {
  // 非文本断言：把页面内联脚本交给 vm 编译，只验证语法
  it('inline scripts compile', () => {
    const scripts = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map(m => m[1]);
    expect(scripts.length).toBeGreaterThan(0);
    for (const code of scripts) expect(() => new vm.Script(code)).not.toThrow();
  });
});
