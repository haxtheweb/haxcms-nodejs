module.exports = {
  plugins: ["babel-plugin-transform-dynamic-import"],
  ignore: [
    "./src/boilerplate/**/*",
    "./src/public/**/*",
    "./src/public/*",
    "./src/lib/vendor/pptx-in-html-out/**/*",
    "./src/lib/vendor/xlsx/**/*",
    "./src/lib/ssr/**/*",
    "./src/lib/shared/**/*",
    // the plugin spec this backend carries is copied as it is (haxtheweb/issues#3450)
    "./src/lib/plugins/spec/**/*",
    // an ES module the plugin system imports by its .mjs name: copied as it is,
    // or babel renames it to .js and dist runs with plugins off
    "./src/lib/plugins/HaxcmsPluginHost.mjs",
  ],
  presets: [
    [
      "@babel/env",
      {
        targets: {
          node: "18",
        },
        corejs: 2,
        useBuiltIns: "usage",
      },
    ],
  ],
};
