// Copies IBM Plex Sans from the npm package into web/public/fonts so the app and the Worker's legal pages
// both load it from the same stable, self-hosted URLs (/fonts/...). No third-party font host.
import { copyFileSync, existsSync, mkdirSync } from "node:fs";

const source = "node_modules/@fontsource/ibm-plex-sans/files";
const target = "web/public/fonts";
const weights = [400, 500, 600, 700];

mkdirSync(target, { recursive: true });
for (const weight of weights) {
  const file = `ibm-plex-sans-latin-${weight}-normal.woff2`;
  if (!existsSync(`${source}/${file}`)) throw new Error(`missing font file ${source}/${file}; is @fontsource/ibm-plex-sans installed?`);
  copyFileSync(`${source}/${file}`, `${target}/${file}`);
}
