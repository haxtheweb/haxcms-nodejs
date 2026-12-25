"use strict";

// Press keys like a person would, and hear what NVDA says back: the same
// methods as orca.cjs. It talks to NVDA's own remote access, on this machine.
//
// Guidepup has a client for that too, but it silences NVDA before every key,
// which cuts off announcements, and it loses phrases that arrive together.

const tls = require("tls");
const { createLineReader, nvdaPhrase } = require("./speech.cjs");

const HOST = "127.0.0.1";
const PORT = 6837;
const CHANNEL = "guidepup"; // the one Guidepup's NVDA joins

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// as in orca.cjs
const QUIET_MS = 1250;
const POLL_MS = 125;
const ANSWER_MS = 3000;

// The key names the tasks use, as [virtual key, scan code, extended].
const KEYS = {
  Tab: [9, 15],
  Return: [13, 28],
  Escape: [27, 1],
  space: [32, 57],
  Down: [40, 80, true],
  Up: [38, 72, true],
  Left: [37, 75, true],
  Right: [39, 77, true],
  shift: [160, 42],
  ctrl: [162, 29],
  alt: [164, 56],
};
// A US keyboard, by the scan code its rows start at.
for (const [row, first] of [
  ["1234567890", 2],
  ["qwertyuiop", 16],
  ["asdfghjkl", 30],
  ["zxcvbnm", 44],
]) {
  [...row].forEach((char, at) => {
    KEYS[char] = [char.toUpperCase().charCodeAt(0), first + at];
  });
}
const PUNCTUATION = {
  " ": KEYS.space,
  "-": [189, 12],
  ".": [190, 52],
  ",": [188, 51],
  "/": [191, 53],
  "'": [222, 40],
};
const SHIFTED = { "!": "1", "@": "2", "#": "3", $: "4", _: "-", "?": "/" };

function keyFor(name) {
  const key = KEYS[name] || PUNCTUATION[name];
  if (!key) throw new Error(`No key for "${name}": add it to nvda.cjs`);
  return key;
}

// "ctrl+shift+s" -> the keys to hold, in order
const chord = (keys) => keys.split("+").map(keyFor);

// "S!" -> shift and s, then shift and 1
const strokes = (text) =>
  [...text].map((char) => {
    const plain = SHIFTED[char] || char.toLowerCase();
    return plain === char ? [keyFor(char)] : [KEYS.shift, keyFor(plain)];
  });

async function connect(certificate) {
  const until = Date.now() + 30000;
  for (;;) {
    try {
      return await new Promise((resolve, reject) => {
        // only the certificate that came with this NVDA. It names no host
        const socket = tls.connect(
          {
            host: HOST,
            port: PORT,
            ca: [certificate],
            checkServerIdentity: () => undefined,
          },
          () => resolve(socket),
        );
        socket.once("error", reject);
      });
    } catch (error) {
      if (Date.now() > until) {
        throw new Error(`NVDA does not answer: ${error.message}`);
      }
      await wait(500);
    }
  }
}

async function createNvda({ version, certificate }) {
  const phrases = [];
  let mark = 0; // where the current step starts
  let lost = null;
  const socket = await connect(certificate);
  const send = (message) => socket.write(`${JSON.stringify(message)}\n`);
  const joined = new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("NVDA's remote access did not let us in")),
      20000,
    );
    socket.setEncoding("utf8");
    socket.on(
      "data",
      createLineReader((message) => {
        if (message.type === "channel_joined") {
          clearTimeout(timer);
          resolve();
        }
        const phrase = nvdaPhrase(message);
        if (phrase) phrases.push(phrase);
      }),
    );
  });
  socket.on("error", (error) => {
    lost = error;
  });
  socket.on("close", () => {
    lost = lost || new Error("it closed the connection");
  });
  send({ type: "protocol_version", version: 2 });
  send({ type: "join", channel: CHANNEL, connection_type: "master" });
  await joined;

  const hit = async (keys) => {
    if (lost) throw new Error(`NVDA is gone: ${lost.message}`);
    const say = ([vk, scan, extended = false], pressed) =>
      send({
        type: "key",
        vk_code: vk,
        scan_code: scan,
        extended,
        pressed,
      });
    for (const key of keys) say(key, true);
    for (const key of [...keys].reverse()) say(key, false);
  };

  return {
    name: version ? `NVDA (${version})` : "NVDA",
    listen() {
      mark = phrases.length;
    },
    spoken: () => phrases.slice(mark),
    // the key names in the tasks: Tab, Return, Escape, Down, ctrl+shift+s
    async press(key) {
      const from = phrases.length;
      await hit(chord(key));
      const until = Date.now() + ANSWER_MS;
      while (phrases.length === from && Date.now() < until) {
        await wait(POLL_MS);
      }
    },
    async type(text) {
      for (const keys of strokes(text)) {
        await hit(keys);
        await wait(45);
      }
    },
    async settle(timeout = 15000) {
      const until = Date.now() + timeout;
      let last = phrases.length;
      let quietSince = Date.now();
      while (Date.now() < until && Date.now() - quietSince < QUIET_MS) {
        await wait(POLL_MS);
        if (phrases.length !== last) {
          last = phrases.length;
          quietSince = Date.now();
        }
      }
    },
    stop: () => socket.destroy(),
  };
}

module.exports = { createNvda, chord, strokes };
