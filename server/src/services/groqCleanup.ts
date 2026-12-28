import fs from 'node:fs/promises';

import { ENV_FILE_PATH } from '../config.js';
import { PREFS_PATH, readPreferences, writePreferences } from './preferencesStore.js';

/// AUG-220: Groq left the product. Older installs still hold its settings and its API key; both are dropped once at startup.
const REMOVED_KEYS = ['liveEngine', 'groqTextEnabled', 'groqTextConsent', 'batchCorrectionEngine', 'groqLiveCorrection', 'groqLiveActionItems'];
const KEY_LINE = /^[ \t]*(?:export[ \t]+)?GROQ_API_KEY[ \t]*=.*(?:\r\n|\n|\r|$)/gm;

/// Never throws: a leftover setting is harmless, a failed start is not. The key itself is never logged.
/// envPath is null in a source checkout: there .env is the developer's own file in the repo root, not app data.
export async function removeGroqSettings(
  prefsPath: string = PREFS_PATH,
  envPath: string | null = process.env.AUGUST_DATA_DIR?.trim() ? ENV_FILE_PATH : null,
): Promise<void> {
  try {
    const prefs = await readPreferences(prefsPath);
    const kept = Object.fromEntries(Object.entries(prefs).filter(([key]) => !REMOVED_KEYS.includes(key)));
    if (Object.keys(kept).length !== Object.keys(prefs).length) {
      await writePreferences(kept, prefsPath);
      console.log('Preferences: removed the settings of the former Groq engine');
    }
  } catch (err) {
    console.warn(`Preferences: could not remove old settings: ${(err as Error).message}`);
  }
  if (!envPath) return;
  try {
    // latin1 maps every byte to one character, so all other lines are written back byte for byte.
    const before = await fs.readFile(envPath, 'latin1');
    const after = before.replace(KEY_LINE, '');
    if (after !== before) {
      await fs.writeFile(envPath, after, 'latin1');
      console.log('Removed the unused Groq API key from the app settings file');
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') console.warn(`Could not clean the app settings file: ${(err as Error).message}`);
  }
}
