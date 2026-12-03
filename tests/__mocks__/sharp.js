// Plain functions (not jest.fn) so restoreMocks: true can't wipe them
function makeInstance() {
  const inst = {};
  [
    'resize', 'rotate', 'jpeg', 'png', 'webp', 'withMetadata',
    'toFormat', 'extract', 'composite', 'flatten', 'grayscale',
  ].forEach((m) => { inst[m] = () => inst; });
  inst.metadata = async () => ({ width: 100, height: 100, format: 'jpeg' });
  inst.toBuffer = async () => Buffer.from('');
  inst.toFile = async () => ({});
  return inst;
}

const sharp = () => makeInstance();
module.exports = sharp;
module.exports.default = sharp;