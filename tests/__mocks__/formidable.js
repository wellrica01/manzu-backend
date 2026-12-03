class MockFormidable {
  constructor() {}
  parse() { return Promise.resolve({ fields: {}, files: {} }); }
  on() {}
}
module.exports = MockFormidable;
module.exports.default = MockFormidable;
module.exports.IncomingForm = MockFormidable;
