// babel.config.js
// babel-jest reads this to transform ESM deps listed in `transformIgnorePatterns` (in package.json's jest block) to CJS at test time.
// Production (npm start, Render) uses node_modules untransformed; this is Jest-only.
module.exports = {
  presets: [
    ['@babel/preset-env', { targets: { node: 'current' } }],
  ],
};
