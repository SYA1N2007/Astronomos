## Example: Reviewing a login function

**User**: Review this login function for security issues.

```js
function login(username, password) {
  const query = `SELECT * FROM users WHERE name='${username}' AND pass='${password}'`;
  return db.query(query);
}
```

**Agent response**:
- **Critical**: SQL injection — `username` and `password` are interpolated directly into the query. Use parameterized queries.
- **Warning**: No input validation — empty strings, excessively long inputs, or special characters are not checked.
- **Suggestion**: Return a generic error message on failure; do not reveal whether the username exists.

## Example: Reviewing a file parser

**User**: Review this CSV parser for correctness.

```js
function parseCSV(text) {
  return text.split('\n').map(line => line.split(','));
}
```

**Agent response**:
- **Critical**: Does not handle quoted fields — `"Smith, John",25` would split into 3 fields instead of 2.
- **Warning**: Does not handle `\r\n` line endings on Windows.
- **Suggestion**: Consider using a dedicated CSV library instead of hand-rolling.
