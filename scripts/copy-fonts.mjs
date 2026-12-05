// Copies IBM Plex Sans and IBM Plex Mono (code, keys and fingerprints, as the mock sets them) from the npm packages into web/public/fonts so the app and the Worker's legal pages
// both load it from the same stable, self-hosted URLs (/fonts/...). No third-party font host.
import { copyFileSync, existsSync, mkdirSync } from "node:fs";

const target = "web/public/fonts";
const families = [
  { name: "ibm-plex-sans", weights: [400, 500, 600, 700] },
  { name: "ibm-plex-mono", weights: [400] }, // 400 only, as the mock loads it
];

mkdirSync(target, { recursive: true });
for (const { name, weights } of families) {
  const source = `node_modules/@fontsource/${name}/files`;
  for (const weight of weights) {
    const file = `${name}-latin-${weight}-normal.woff2`;
    if (!existsSync(`${source}/${file}`)) throw new Error(`missing font file ${source}/${file}; is @fontsource/${name} installed?`);
    copyFileSync(`${source}/${file}`, `${target}/${file}`);
  }
}
