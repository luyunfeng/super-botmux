import { expect, it, vi } from 'vitest';
import { setupSuperSquad } from '../src/setup/super-squad.js';

it('previews without provisioning and resumes a partially created squad without replacing a custom role', async () => {
  const bots: Array<{ name: string; larkAppId: string; defaultWorkingDir: string; backendType: string; allowedUsers: string[]; allowedChatGroups: string[] }> = [];
  const roles = new Map<string, string>();
  const args = ['owner@example.com', 'oc_test'];
  const add = vi.fn(async (flags: string[]) => {
    const value = (flag: string) => flags[flags.indexOf(flag) + 1];
    bots.push({
      name: value('--name'), larkAppId: `cli_${bots.length}`,
      defaultWorkingDir: value('--default-working-dir'), backendType: value('--backend'),
      allowedUsers: [value('--allowed-users')], allowedChatGroups: [value('--allowed-chat-groups')],
    });
  });
  const services = {
    list: () => bots, configure: add,
    hasRole: (id: string, chat: string) => roles.has(id + chat),
    saveRole: (id: string, chat: string, role: string) => { roles.set(id + chat, role); },
  };
  await setupSuperSquad([...args, '--plan'], services);
  expect(add).not.toHaveBeenCalled();
  add.mockImplementationOnce(add.getMockImplementation()!).mockRejectedValueOnce(new Error('QR interrupted'));
  await expect(setupSuperSquad(args, services)).rejects.toThrow('QR interrupted');
  expect(roles.size).toBe(1);
  roles.set('cli_0oc_test', 'custom');
  await setupSuperSquad(args, services);
  await setupSuperSquad(args, services);
  expect(roles.size).toBe(2);
  expect(roles.get('cli_0oc_test')).toBe('custom');
  expect(add).toHaveBeenCalledTimes(3);
  await expect(setupSuperSquad([args[0], 'oc_other'], services)).rejects.toThrow('已有其他绑定');
});

it('validates both CLI choices before creating bots and migrates only the requested existing role', async () => {
  const args = ['owner@example.com', 'oc_test'];
  const list = () => ['super-lead','super-steward'].map(name => ({
    name, larkAppId: name, cliId: 'codex', defaultWorkingDir: process.cwd(), backendType: 'herdr',
    allowedUsers: [args[0]], allowedChatGroups: [args[1]],
  }));
  const services = { list, configure: vi.fn(), hasRole: () => true, saveRole: vi.fn() };
  await expect(setupSuperSquad([...args,'--steward-cli','bogus'], services)).rejects.toThrow('未知 CLI');
  expect(services.configure).not.toHaveBeenCalled();
  await setupSuperSquad([...args,'--steward-cli','doubao'], services);
  expect(services.configure.mock.calls).toEqual([[['edit','super-steward','--cli','doubao']]]);
  expect(services.saveRole).not.toHaveBeenCalled();
});

it('clears only the lead default directory when enabling roaming for an existing squad', async () => {
  const args = ['owner@example.com','oc_test'];
  const bots = ['super-lead','super-steward'].map(name => ({
    name, larkAppId:name, cliId:'codex', defaultWorkingDir:process.cwd(), backendType:'herdr',
    allowedUsers:[args[0]], allowedChatGroups:[args[1]],
  }));
  const services = { list:()=>bots, configure:vi.fn(), hasRole:()=>true, saveRole:vi.fn() };
  await setupSuperSquad([...args,'--roaming-lead'],services);
  expect(services.configure.mock.calls).toEqual([[['edit','super-lead','--default-working-dir','-']]]);
});
