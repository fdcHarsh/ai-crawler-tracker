# Contributing

Thanks for helping. The most useful contributions are corrections to the crawler list and reports of numbers that look wrong.

- **Crawlers:** edit `src/known-bots.json`. More specific names go above more general ones (first match wins). Add the operator's published address list URL under `ips` when there is one. Both the Worker and the Python tools read this file.
- **Scanner paths:** the `probes` list in the same file. Keep each pattern narrow: it should match a file name or endpoint, never a word that can appear in an ordinary page address.
- **Code:** run `npm run check` and `python3 test/test_tools.py` before opening a pull request, and add a test for what you change. Keep the dashboard free of scripts and outside files.
- **Security issues:** see [SECURITY.md](SECURITY.md), not public issues.
