# Decision records

| #                                                                   | Decision                                                                            | Status                       |
| ------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | ---------------------------- |
| [0001](0001-record-architecture-decisions.md)                       | Record architecture decisions                                                       | Accepted                     |
| [0002](0002-hybrid-deployment.md)                                   | Hybrid deployment                                                                   | Accepted                     |
| [0003](0003-integrate-existing-agent-runtimes.md)                   | Integrate existing agent runtimes, own the orchestration                            | Accepted                     |
| [0004](0004-typescript-first-python-where-it-earns-it.md)           | TypeScript first, Python where it provides a real advantage                         | Accepted                     |
| [0005](0005-modular-monolith-and-postgres-first-storage.md)         | Modular monolith and PostgreSQL-first storage                                       | Accepted                     |
| [0006](0006-tenant-isolation.md)                                    | Tenant isolation in the database                                                    | Accepted                     |
| [0007](0007-build-the-sandbox-early.md)                             | Build the sandbox early, as a foundation                                            | Accepted                     |
| [0008](0008-functional-source-license.md)                           | License the engine under the Functional Source License                              | Accepted                     |
| [0009](0009-data-access-and-migrations.md)                          | Data access, PostgreSQL versions and migrations                                     | Accepted                     |
| [0010](0010-api-keys-and-audit-log.md)                              | API keys and the audit log                                                          | Accepted                     |
| [0011](0011-event-ingestion.md)                                     | Event ingestion: the contract and the storage                                       | Accepted                     |
| [0012](0012-jobs-and-cross-tenant-claiming.md)                      | Jobs: a PostgreSQL queue, and how workers find work                                 | Accepted                     |
| [0013](0013-event-processing.md)                                    | Event processing: one job per batch, recomputed hourly counts                       | Accepted                     |
| [0014](0014-worker-process.md)                                      | The worker process: two logins, checked before it starts                            | Accepted                     |
| [0015](0015-migration-command.md)                                   | The migration command: wrong login refused, failures by code                        | Accepted                     |
| [0016](0016-sandbox-policy-and-driver-interface.md)                 | The sandbox policy and driver interface: nothing implied                            | Accepted                     |
| [0017](0017-hardened-container-driver.md)                           | The hardened container driver: every option written out                             | Accepted                     |
| [0018](0018-gvisor-driver.md)                                       | The gVisor driver: the same container under another kernel                          | Accepted                     |
| [0019](0019-pin-github-actions.md)                                  | Every GitHub Action pinned to a commit, and a check that fails                      | Accepted                     |
| [0020](0020-escape-and-abuse-tests.md)                              | Escape and abuse tests on both runtimes, from what was seen                         | Accepted                     |
| [0021](0021-a-user-id-of-its-own-for-each-run.md)                   | A user and group id of its own for each run                                         | Accepted                     |
| [0022](0022-the-demo-application.md)                                | The demo application, correct on main, its faults kept outside                      | Accepted                     |
| [0023](0023-the-incident-catalogue.md)                              | The incident catalogue: exact-text faults, proven                                   | Accepted                     |
| [0024](0024-repository-analysis.md)                                 | Repository analysis: a parser in the sandbox, a checked answer                      | Accepted                     |
| [0025](0025-analysis-in-the-sandbox.md)                             | The analysis in the sandbox: staged, bounded, checked on exit                       | Accepted                     |
| [0026](0026-system-graph-storage.md)                                | The system graph in Postgres: immutable runs, per tenant                            | Accepted                     |
| [0027](0027-github-app-read-only.md)                                | Reading a repository: a read-only GitHub App, a one-repo token                      | Accepted                     |
| [0028](0028-unpacking-a-repository-archive.md)                      | Unpacking a repository archive: a small reader, bounded                             | Accepted                     |
| [0029](0029-connecting-an-archive-to-the-analysis.md)               | Connecting an archive to the analysis: unpack, stage, analyse                       | Accepted                     |
| [0030](0030-long-jobs.md)                                           | Jobs that take long: the work runs with no transaction open                         | Accepted                     |
| [0031](0031-connecting-a-repository-and-asking-for-an-analysis.md)  | Connecting a repository and asking for an analysis: the API records, a worker does  | Accepted                     |
| [0032](0032-the-job-that-analyses-a-repository.md)                  | The job that analyses a repository                                                  | Accepted                     |
| [0033](0033-api-key-scopes.md)                                      | API key scopes                                                                      | Accepted                     |
| [0034](0034-analysis-routes.md)                                     | The routes that connect a repository and ask for an analysis                        | Accepted                     |
| [0035](0035-the-process-that-analyses-repositories.md)              | The process that analyses repositories                                              | Accepted (image not decided) |
| [0036](0036-reading-the-graph-apart-from-building-it.md)            | Reading the graph apart from building it: a package of its own                      | Accepted                     |
| [0037](0037-graph-routes.md)                                        | The routes that read a graph                                                        | Accepted                     |
| [0038](0038-the-test-of-the-whole-path.md)                          | The test of the whole path                                                          | Accepted                     |
| [0039](0039-the-model-gateway.md)                                   | The model gateway                                                                   | Accepted for the first part  |
| [0040](0040-failover-and-a-circuit-breaker.md)                      | Failover and a circuit breaker in the model gateway                                 | Accepted                     |
| [0041](0041-budgets-in-the-model-gateway.md)                        | Budgets in the model gateway                                                        | Accepted for the part built  |
| [0042](0042-a-budget-ledger-in-postgresql.md)                       | A budget ledger in PostgreSQL                                                       | Accepted for the part built  |
| [0043](0043-an-adapter-for-the-anthropic-messages-api.md)           | An adapter for the Anthropic Messages API                                           | Accepted for the part built  |
| [0044](0044-a-providers-terms-for-data.md)                          | A provider's terms for data, apart from the organisation's policy                   | Accepted                     |
| [0045](0045-an-adapter-for-openai-compatible-endpoints.md)          | An adapter for OpenAI-compatible endpoints                                          | Accepted for the part built  |
| [0046](0046-one-live-check-for-every-provider.md)                   | One live check for every provider                                                   | Accepted for the part built  |
| [0047](0047-a-role-and-a-command-for-spending-limits.md)            | A role and a command for spending limits                                            | Accepted for the part built  |
| [0048](0048-reading-what-has-been-spent.md)                         | Reading what has been spent                                                         | Accepted for the part built  |
| [0049](0049-a-diagnosis-the-platform-checks.md)                     | A diagnosis that the model proposes and the platform checks                         | Accepted for the part built  |
| [0050](0050-measuring-a-diagnosis-shown-and-withheld.md)            | Measuring a diagnosis: with the file shown and with it withheld                     | Accepted for the part built  |
| [0051](0051-running-the-diagnosis-evaluation-on-a-real-provider.md) | Running the diagnosis evaluation on a real provider, with the demo shop's data only | Accepted for the part built  |
| [0052](0052-choosing-the-files-that-a-diagnosis-is-shown.md)        | Choosing the files that a diagnosis is shown                                        | Accepted for the part built  |
| [0053](0053-checking-a-change-before-it-is-applied.md)              | Checking a change that a model proposes, before anything applies it                 | Accepted for the part built  |
| [0054](0054-verifying-a-proposed-change-by-experiment.md)           | Verifying a proposed change by experiment                                           | Accepted for the part built  |
| [0055](0055-reading-real-bugs-from-a-public-dataset.md)             | Reading real bugs from a public dataset                                             | Accepted for the part built  |
| [0056](0056-judging-the-demo-shop-in-the-sandbox.md)                | Judging the demo shop in the sandbox                                                | Accepted for the part built  |
| [0057](0057-running-a-models-fixes-live-in-the-sandbox.md)          | Running a model's fixes live, judged in the sandbox                                 | Accepted for the part built  |

See [0001](0001-record-architecture-decisions.md) for the format and when to write one.
