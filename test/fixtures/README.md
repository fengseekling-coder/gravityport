# Fixtures for third-party sites and services

- Take the sample from the real site or service first (URL shapes, field names, id formats), strip signatures and account data, and build the fixture from it. A fixture invented from memory or from an open-source reimplementation only proves the code matches the invention; the real site can still fail every time.
- Record where and when the sample was taken in the fixture's file name or neighbouring comment (the existing dated names show the pattern).
- Third-party sites roll out redesigns per account or per region. Before trusting a sample, confirm it comes from the same page version the user is reporting about, and do not infer one browser's page from another's.
- When a fix rests on an assumption about the real page, check that assumption against the real page (read-only) before merging; green tests on invented data do not count.
- Keep samples small and anonymised: replace account, project and media ids with fake values and truncate long text.
