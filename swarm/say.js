// What the command line says to the person who runs a node, in plain words.
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

// The command as people must type it, without showing their user name, because
// they share screenshots. The installers set BLURIT_DIR.
export function typed({ env = process.env, platform = process.platform, home = homedir() } = {}) {
  if (!env.BLURIT_DIR) return 'node blurit.js';
  if (platform !== 'win32') return join(env.BLURIT_DIR, 'blurit').replace(home + '/', '~/');
  const dir = resolve(env.BLURIT_DIR);
  const usual = env.LOCALAPPDATA && resolve(env.LOCALAPPDATA, 'BluritNode');
  return `& "${dir.toLowerCase() === usual?.toLowerCase() ? '$env:LOCALAPPDATA\\BluritNode' : dir}\\blurit.cmd"`;
}

const count = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

// Posts only carry a rough time, so this never sounds more exact than it is.
function ago(at, now) {
  const minutes = Math.max(0, Math.floor((now - at) / 60_000));
  if (minutes < 20) return 'a short time ago';
  return minutes < 60 ? `about ${Math.floor(minutes / 10) * 10} minutes ago` : `about ${count(Math.floor(minutes / 60), 'hour')} ago`;
}

export function flaggedText(posts, command = typed(), now = Date.now()) {
  if (!posts.length) return `No reported posts on this node.
Only reports made on this node's own page arrive here. A new one can take a few minutes.`;
  // Strangers wrote these texts. JSON.stringify keeps hidden control characters
  // from doing anything in the terminal.
  const list = posts.map(({ key, at, text }) => `  ${JSON.stringify(text)}
  written ${ago(Date.parse(at), now)}. To hide it on this node, run:
  ${command} hide ${key}`);
  return `${count(posts.length, 'reported post')} on this node:\n\n${list.join('\n\n')}`;
}

export const statusText = ({ posts, nodes }) => `Your node is running.
Posts on the board: ${posts}
Other nodes found:  ${nodes}${nodes ? '' : '  (this can take a few minutes after the start)'}`;
