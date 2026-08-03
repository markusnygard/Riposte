/**
 * CLI: riposte-import-ograf <set-dir> <ograf-dir>
 *
 * Imports an OGraf graphic folder into a Riposte set project.
 */

import { importOgraf } from './import-ograf.ts';

const [, , setDir, ografDir] = process.argv;
if (!setDir || !ografDir) {
  console.error('Usage: riposte-import-ograf <set-dir> <ograf-dir>');
  process.exit(1);
}

const result = await importOgraf(ografDir, setDir);
console.log(JSON.stringify(result, null, 2));
