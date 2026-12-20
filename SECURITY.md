# `DrumScript-web` Security Policy

<!--date_added: sat-19-dec-2026-->
<!--date_updated: sat-19-dec-2026-->

## Reporting a vulnerability

**Do not open a public GitHub issue for security vulnerabilities.**

Email *hello.drumscript@gmail.com* with:

- A description of the vulnerability and its possible impact.
- Steps to reproduce, or a minimal proof of concept.
- The page affected, and your browser and version.

The development team is small. Please expect a response within 1 calendar month.

## Scope

DrumScript-web is a static site. It has no server, accounts or database, and audio is processed in the visitor's browser. Relevant reports include:

- A way for a page to send audio, file names or results off the visitor's device.
- A way to run a script on the site that the site did not intend (for example through a file name or an error message).
- A library loaded from a CDN that is not pinned to an exact version, or that has a known vulnerability.

Vulnerabilities in the DrumScript Python package should be reported under its own [security policy](https://github.com/DrumScript/DrumScript/blob/main/SECURITY.md).

---

<!--END-->
