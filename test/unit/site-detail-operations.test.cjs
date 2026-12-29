const test = require("node:test");
const assert = require("node:assert/strict");
const {
  applySiteDetailOperation,
} = require("../../src/lib/siteDetailOperations.js");

function fakeSite() {
  const calls = { save: 0, commit: [], alt: 0 };
  const site = {
    calls,
    manifest: {
      title: "Old title",
      description: "Old description",
      license: "by-nc",
      items: [{ id: "a", title: "Page" }],
      metadata: {
        author: { name: "Keep Me" },
        site: { name: "s", updated: 1 },
        theme: {
          element: "journey-theme",
          variables: { icon: "av:album", image: "x.jpg" },
        },
      },
      save: async () => {
        calls.save++;
      },
    },
    updateAlternateFormats: async () => {
      calls.alt++;
    },
    rebuildManagedFiles: async () => {
      calls.managed = (calls.managed || 0) + 1;
    },
    gitCommit: async (msg) => {
      calls.commit.push(msg);
    },
  };
  return site;
}

const without = (m) => {
  const c = JSON.parse(JSON.stringify(m));
  delete c.title;
  delete c.description;
  delete c.metadata.site.updated;
  delete c.metadata.theme.variables.icon;
  return c;
};

test("setTitle changes only the title, trimmed and tag-free", async () => {
  const site = fakeSite();
  const before = without(site.manifest);
  const r = await applySiteDetailOperation(site, {
    operation: "setTitle",
    title: "  <b>New</b> title ",
  });
  assert.equal(site.manifest.title, "New title");
  assert.equal(site.manifest.description, "Old description");
  assert.equal(site.manifest.metadata.theme.variables.icon, "av:album");
  assert.deepEqual(without(site.manifest), before);
  assert.equal(r.site.title, "New title");
  assert.equal(site.calls.save, 1);
  assert.deepEqual(site.calls.commit, ["Site operation: setTitle"]);
});

test("setTitle refuses a blank or null title and writes nothing", async () => {
  for (const title of ["", "   ", "null", undefined]) {
    const site = fakeSite();
    await assert.rejects(
      applySiteDetailOperation(site, { operation: "setTitle", title }),
      (e) => e.status === 400,
    );
    assert.equal(site.manifest.title, "Old title");
    assert.equal(site.calls.save, 0);
  }
});

test("setDescription allows empty and changes only the description", async () => {
  const site = fakeSite();
  const before = without(site.manifest);
  await applySiteDetailOperation(site, {
    operation: "setDescription",
    description: "",
  });
  assert.equal(site.manifest.description, "");
  assert.equal(site.manifest.title, "Old title");
  assert.deepEqual(without(site.manifest), before);
});

test("setIcon sets and clears theme.variables.icon only", async () => {
  const site = fakeSite();
  await applySiteDetailOperation(site, {
    operation: "setIcon",
    icon: "icons:star",
  });
  assert.equal(site.manifest.metadata.theme.variables.icon, "icons:star");
  assert.equal(site.manifest.metadata.theme.variables.image, "x.jpg");
  await applySiteDetailOperation(site, { operation: "setIcon", icon: "" });
  assert.equal("icon" in site.manifest.metadata.theme.variables, false);
  assert.equal(site.manifest.metadata.theme.variables.image, "x.jpg");
});

test("setIcon saved again is not encoded twice", async () => {
  const site = fakeSite();
  await applySiteDetailOperation(site, {
    operation: "setIcon",
    icon: 'a & "b"',
  });
  const stored = site.manifest.metadata.theme.variables.icon;
  assert.equal(stored, "a &amp; &quot;b&quot;");
  await applySiteDetailOperation(site, { operation: "setIcon", icon: stored });
  assert.equal(site.manifest.metadata.theme.variables.icon, stored);
});

test("unknown or missing operations are refused", async () => {
  for (const operation of ["", "setLicense", undefined]) {
    const site = fakeSite();
    await assert.rejects(
      applySiteDetailOperation(site, { operation }),
      (e) => e.status === 400,
    );
    assert.equal(site.calls.save, 0);
  }
});

test("setImage changes only the banner, through the URL filter", async () => {
  const site = fakeSite();
  site.manifest.metadata.theme.variables.imageAlt = "Old alt";
  const before = JSON.parse(JSON.stringify(site.manifest));
  const r = await applySiteDetailOperation(site, {
    operation: "setImage",
    image: "  files/banner-2.jpg ",
  });
  const vars = site.manifest.metadata.theme.variables;
  assert.equal(vars.image, "files/banner-2.jpg");
  assert.equal(vars.imageAlt, "Old alt");
  assert.equal(r.site.image, "files/banner-2.jpg");
  // nothing else moved
  const after = JSON.parse(JSON.stringify(site.manifest));
  delete after.metadata.theme.variables.image;
  delete before.metadata.theme.variables.image;
  delete after.metadata.site.updated;
  delete before.metadata.site.updated;
  assert.deepEqual(after, before);
  assert.deepEqual(site.calls.commit, ["Site operation: setImage"]);
});

test("setImage refuses script and data addresses instead of storing them", async () => {
  for (const image of ["javascript:alert(1)", "data:text/html;base64,AA"]) {
    const site = fakeSite();
    await assert.rejects(
      applySiteDetailOperation(site, { operation: "setImage", image }),
      (e) => e.status === 400,
    );
    assert.equal(site.manifest.metadata.theme.variables.image, "x.jpg");
    assert.equal(site.calls.save, 0);
  }
  await assert.rejects(
    applySiteDetailOperation(fakeSite(), { operation: "setImage" }),
    (e) => e.status === 400,
  );
});

test("an empty setImage removes the banner and its alt text", async () => {
  const site = fakeSite();
  site.manifest.metadata.theme.variables.imageAlt = "Old alt";
  await applySiteDetailOperation(site, { operation: "setImage", image: "" });
  const vars = site.manifest.metadata.theme.variables;
  assert.equal("image" in vars, false);
  assert.equal("imageAlt" in vars, false);
  assert.equal(vars.icon, "av:album");
});

test("setImageAlt stores plain text and allows empty", async () => {
  const site = fakeSite();
  await applySiteDetailOperation(site, {
    operation: "setImageAlt",
    imageAlt: "  Sunset & <b>hills</b> ",
  });
  assert.equal(
    site.manifest.metadata.theme.variables.imageAlt,
    "Sunset & hills",
  );
  assert.equal(site.manifest.metadata.theme.variables.image, "x.jpg");
  await applySiteDetailOperation(site, {
    operation: "setImageAlt",
    imageAlt: "",
  });
  assert.equal(site.manifest.metadata.theme.variables.imageAlt, "");
  await assert.rejects(
    applySiteDetailOperation(site, { operation: "setImageAlt" }),
    (e) => e.status === 400,
  );
});

test("setAuthorName stores plain text, keeps the rest of the author, and an empty name removes it", async () => {
  const site = fakeSite();
  site.manifest.metadata.author.email = "keep@example.com";
  const r = await applySiteDetailOperation(site, {
    operation: "setAuthorName",
    authorName: "  Jane <b>Doe</b> ",
  });
  assert.equal(site.manifest.metadata.author.name, "Jane Doe");
  assert.equal(site.manifest.metadata.author.email, "keep@example.com");
  assert.equal(site.manifest.title, "Old title");
  assert.equal(r.site.authorName, "Jane Doe");
  assert.deepEqual(site.calls.commit, ["Site operation: setAuthorName"]);
  await applySiteDetailOperation(site, {
    operation: "setAuthorName",
    authorName: "",
  });
  assert.equal("name" in site.manifest.metadata.author, false);
  assert.equal(site.manifest.metadata.author.email, "keep@example.com");
  await assert.rejects(
    applySiteDetailOperation(site, { operation: "setAuthorName" }),
    (e) => e.status === 400,
  );
});

test("setAuthorImage passes the URL filter, refuses script and data addresses, and an empty value removes it", async () => {
  const site = fakeSite();
  delete site.manifest.metadata.author;
  const r = await applySiteDetailOperation(site, {
    operation: "setAuthorImage",
    authorImage: " files/me.png ",
  });
  assert.equal(site.manifest.metadata.author.image, "files/me.png");
  assert.equal(r.site.authorImage, "files/me.png");
  assert.equal(site.manifest.metadata.theme.variables.image, "x.jpg");
  for (const authorImage of [
    "javascript:alert(1)",
    "data:text/html;base64,AA",
  ]) {
    const saves = site.calls.save;
    await assert.rejects(
      applySiteDetailOperation(site, {
        operation: "setAuthorImage",
        authorImage,
      }),
      (e) => e.status === 400,
    );
    assert.equal(site.manifest.metadata.author.image, "files/me.png");
    assert.equal(site.calls.save, saves);
  }
  await applySiteDetailOperation(site, {
    operation: "setAuthorImage",
    authorImage: "",
  });
  assert.equal("image" in site.manifest.metadata.author, false);
});

test("author operations are refused where the platform turns author settings off", async () => {
  for (const platform of [
    { authorManifest: false },
    { features: { authorManifest: false } },
  ]) {
    const site = fakeSite();
    site.manifest.metadata.platform = platform;
    await assert.rejects(
      applySiteDetailOperation(site, {
        operation: "setAuthorName",
        authorName: "Someone",
      }),
      (e) => e.status === 403,
    );
    assert.equal(site.manifest.metadata.author.name, "Keep Me");
    assert.equal(site.calls.save, 0);
    // the other site fields are not author settings
    await applySiteDetailOperation(site, { operation: "setTitle", title: "T" });
    assert.equal(site.manifest.title, "T");
  }
});

test("a new title or description rebuilds the generated files, which name the site by them (haxtheweb/issues#3593 T6)", async () => {
  for (const change of [
    { operation: "setTitle", title: "New title" },
    { operation: "setDescription", description: "New description" },
  ]) {
    const site = fakeSite();
    await applySiteDetailOperation(site, change);
    assert.equal(site.calls.managed, 1, change.operation);
  }
  // a value the generated files don't carry leaves them alone
  const site = fakeSite();
  await applySiteDetailOperation(site, {
    operation: "setIcon",
    icon: "av:mic",
  });
  assert.equal(site.calls.managed || 0, 0);
});

test("setLogo keeps a site file or web address, refuses paths out of the site, rebuilds the generated files", async () => {
  const site = fakeSite();
  const r = await applySiteDetailOperation(site, {
    operation: "setLogo",
    logo: " files/logo.png ",
  });
  assert.equal(site.manifest.metadata.site.logo, "files/logo.png");
  assert.equal(r.site.logo, "files/logo.png");
  assert.equal(site.calls.managed, 1);
  assert.equal(site.manifest.title, "Old title");
  for (const logo of [
    "files/../../etc/passwd",
    "../secret.png",
    "/etc/passwd",
    "javascript:alert(1)",
    "data:image/png;base64,AA",
  ]) {
    const saves = site.calls.save;
    await assert.rejects(
      applySiteDetailOperation(site, { operation: "setLogo", logo }),
      (e) => e.status === 400,
      logo,
    );
    assert.equal(site.manifest.metadata.site.logo, "files/logo.png");
    assert.equal(site.calls.save, saves);
  }
  await applySiteDetailOperation(site, { operation: "setLogo", logo: "" });
  assert.equal("logo" in site.manifest.metadata.site, false);
});

test("setLicense takes only a code on the license list", async () => {
  const site = fakeSite();
  const r = await applySiteDetailOperation(site, {
    operation: "setLicense",
    license: "CC0",
  });
  assert.equal(site.manifest.license, "cc0");
  assert.equal(r.site.license, "cc0");
  assert.equal(site.calls.managed, 1);
  for (const license of ["", "not-a-license", "<b>by</b>x", null]) {
    await assert.rejects(
      applySiteDetailOperation(site, { operation: "setLicense", license }),
      (e) => e.status === 400,
      String(license),
    );
  }
  assert.equal(site.manifest.license, "cc0");
});

test("setAuthorEmail stores a plain address, refuses anything else, empty removes it", async () => {
  const site = fakeSite();
  const r = await applySiteDetailOperation(site, {
    operation: "setAuthorEmail",
    authorEmail: " jane@example.com ",
  });
  assert.equal(site.manifest.metadata.author.email, "jane@example.com");
  assert.equal(r.site.authorEmail, "jane@example.com");
  assert.equal(site.manifest.metadata.author.name, "Keep Me");
  for (const authorEmail of ["jane", "jane@", "a b@c.d", '"x"@y.z', 7]) {
    await assert.rejects(
      applySiteDetailOperation(site, {
        operation: "setAuthorEmail",
        authorEmail,
      }),
      (e) => e.status === 400,
      String(authorEmail),
    );
  }
  await applySiteDetailOperation(site, {
    operation: "setAuthorEmail",
    authorEmail: "",
  });
  assert.equal("email" in site.manifest.metadata.author, false);
});

test("setAuthorSocialLink and setAuthorSocialLink2 pass the URL filter", async () => {
  const site = fakeSite();
  await applySiteDetailOperation(site, {
    operation: "setAuthorSocialLink",
    authorSocialLink: "https://example.social/@jane",
  });
  const r = await applySiteDetailOperation(site, {
    operation: "setAuthorSocialLink2",
    authorSocialLink2: "https://example.org/jane",
  });
  assert.equal(
    site.manifest.metadata.author.socialLink,
    "https://example.social/@jane",
  );
  assert.equal(r.site.authorSocialLink2, "https://example.org/jane");
  await assert.rejects(
    applySiteDetailOperation(site, {
      operation: "setAuthorSocialLink",
      authorSocialLink: "javascript:alert(1)",
    }),
    (e) => e.status === 400,
  );
  assert.equal(
    site.manifest.metadata.author.socialLink,
    "https://example.social/@jane",
  );
  await applySiteDetailOperation(site, {
    operation: "setAuthorSocialLink",
    authorSocialLink: null,
  });
  assert.equal("socialLink" in site.manifest.metadata.author, false);
  assert.equal(
    site.manifest.metadata.author.socialLink2,
    "https://example.org/jane",
  );
});

test("each new operation follows its settings' platform switch", async () => {
  const cases = [
    ["seoManifest", { operation: "setLogo", logo: "files/l.png" }],
    ["authorManifest", { operation: "setLicense", license: "by" }],
    ["authorManifest", { operation: "setAuthorEmail", authorEmail: "a@b.co" }],
    [
      "authorManifest",
      { operation: "setAuthorSocialLink", authorSocialLink: "https://a.b" },
    ],
    [
      "authorManifest",
      { operation: "setAuthorSocialLink2", authorSocialLink2: "https://a.b" },
    ],
  ];
  for (const [capability, details] of cases) {
    const site = fakeSite();
    site.manifest.metadata.platform = { features: { [capability]: false } };
    await assert.rejects(
      applySiteDetailOperation(site, details),
      (e) => e.status === 403,
      details.operation,
    );
    assert.equal(site.calls.save, 0);
    // the other switch does not block it
    const other = fakeSite();
    other.manifest.metadata.platform = {
      features: {
        [capability === "seoManifest" ? "authorManifest" : "seoManifest"]:
          false,
      },
    };
    await applySiteDetailOperation(other, details);
  }
});
