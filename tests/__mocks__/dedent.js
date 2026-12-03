const dedent = (strings, ...values) => {
  if (Array.isArray(strings)) {
    return strings.reduce((result, str, i) => result + str + (values[i] || ""), "");
  }
  return String(strings);
};
dedent.default = dedent;
module.exports = dedent;
