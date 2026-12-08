"use strict";

// The Future Traveler eras, from the era contract registry in the committed
// webcomponents build (hax-network-bar/lib/hax-future-traveler-registry.js,
// haxtheweb/issues#3462), so the clips and the rest of HAX share one list.

const crypto = require("crypto");
const path = require("path");
const { pathToFileURL } = require("url");

const REGISTRY = path.join(
  __dirname,
  "..",
  "..",
  "..",
  "src",
  "public",
  "build",
  "es6",
  "node_modules",
  "@haxtheweb",
  "hax-network-bar",
  "lib",
  "hax-future-traveler-registry.js",
);

async function loadEras() {
  const mod = await import(pathToFileURL(REGISTRY).href);
  return Object.values(mod.HAX_TRAVELER_REGISTRY).filter(
    (e) => e && e.kind === "era" && e.palette && e.phrase,
  );
}

// The era for a clip: the one asked for by id, else one at random
async function pickEra(id) {
  const eras = await loadEras();
  if (id) {
    const found = eras.find((e) => e.id === id);
    if (!found) {
      throw new Error(
        "no era " + id + "; eras are " + eras.map((e) => e.id).join(", "),
      );
    }
    return found;
  }
  return eras[crypto.randomInt(eras.length)];
}

module.exports = { loadEras, pickEra };
