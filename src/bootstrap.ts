/**
 * Run by an admin after installing Incus, and again after changing the settings: creates or updates the student bridge and its ACL, and
 * creates the bastion. The service itself never changes host networking.
 *
 *   BASTION_LISTEN=<address of this host>:2222 BASTION_INSTANCE=bastion npm run bootstrap
 *   ... bootstrap.js network      only the bridge and its ACL: the images are built on it, and the bastion needs an image
 */
import { bastionUserData } from './bastion.js';
import { loadConfig } from './config.js';
import { Incus } from './incus/client.js';
import { NON_PUBLIC_V4, aclRules, addressPlan, checkDenyPorts, networkConfig, type NetworkSettings } from './incus/policy.js';

const cfg = loadConfig({ ENV_NAME: 'dev', OIDC_ISSUER: 'http://unused', DATABASE_URL: 'unused', ...process.env });
// Private ranges are always shut. Public addresses of your own servers or campus are not known here, so forgetting them must not pass.
const deny = process.env.EXTRA_DENY_CIDRS;
if (deny === undefined) throw new Error('EXTRA_DENY_CIDRS is required: public ranges that students must not reach, or empty for none');
const plan = addressPlan(cfg.gatewayCidr);
const n: NetworkSettings = {
  network: cfg.network,
  acl: `${cfg.network}-acl`,
  gatewayCidr: cfg.gatewayCidr,
  bastionAddress: plan.bastion,
  extraDeny: deny.split(',').map((x) => x.trim()).filter(Boolean),
  denyPorts: checkDenyPorts(process.env.DENY_PORTS),
};
if (!/^10\.|^172\.(1[6-9]|2\d|3[01])\.|^192\.168\./.test(n.gatewayCidr)) throw new Error('STUDENT_GATEWAY must be in a private range');

const incus = new Incus(cfg.incusSocket);
console.log('acl', n.acl, await incus.ensure('/1.0/network-acls', '/1.0/network-acls', { name: n.acl, description: 'Crispr students: public internet only', config: {}, ...aclRules(n) }));
// The ACL must exist before the network refers to it.
console.log('network', n.network, await incus.ensure('/1.0/networks', '/1.0/networks', { name: n.network, type: 'bridge', description: 'Crispr student machines', config: networkConfig(n) }));
console.log('denied ranges', [...NON_PUBLIC_V4, ...n.extraDeny].join(' '), '  denied ports', n.denyPorts || 'none');

const pool = await incus.getOrNull<{ driver: string }>(`/1.0/storage-pools/${encodeURIComponent(cfg.storagePool)}`);
if (!pool) console.warn(`storage pool ${cfg.storagePool} does not exist: create it first, see RUNBOOK.txt`);
else if (pool.driver === 'dir') console.warn(`storage pool ${cfg.storagePool} uses the dir driver, which cannot enforce disk quotas`);

if (cfg.bastionInstance && pool && process.argv[2] !== 'network') {
  const listen = process.env.BASTION_LISTEN;
  if (!listen || !/^\d+\.\d+\.\d+\.\d+:\d+$/.test(listen)) throw new Error('BASTION_LISTEN is required: <address of this host>:<port> where students connect');
  if (await incus.getInstance('default', cfg.bastionInstance)) console.log('bastion', cfg.bastionInstance, 'exists');
  else {
    const img = cfg.images['debian-12'];
    if (!img) throw new Error('IMAGES has no debian-12 for the bastion');
    await incus.wait(await incus.createInstance('default', {
      name: cfg.bastionInstance,
      type: 'container',
      source: { type: 'image', alias: img.alias, ...(img.server ? { server: img.server, protocol: img.protocol ?? 'simplestreams' } : {}) },
      profiles: [],
      config: {
        'limits.cpu': '1', 'limits.memory': '512MiB', 'limits.processes': '500', 'security.idmap.isolated': 'true', 'boot.autostart': 'true',
        'cloud-init.user-data': bastionUserData(cfg.bastionUser),
      },
      devices: {
        root: { type: 'disk', path: '/', pool: cfg.storagePool, size: '4GiB' },
        eth0: { type: 'nic', name: 'eth0', network: cfg.network, 'ipv4.address': plan.bastion, 'limits.egress': '100Mbit', 'security.mac_filtering': 'true', 'security.ipv4_filtering': 'true' },
        // nat keeps the student's address, so sshd logs where a login came from.
        ssh: { type: 'proxy', nat: 'true', listen: `tcp:${listen}`, connect: `tcp:${plan.bastion}:22` },
      },
    }), 1800);
    console.log('bastion', cfg.bastionInstance, 'created, listens on', listen);
  }
  // Also after an earlier run that was interrupted.
  if ((await incus.getState('default', cfg.bastionInstance))?.status !== 'Running') await incus.setState('default', cfg.bastionInstance, 'start');
}
await incus.close();
