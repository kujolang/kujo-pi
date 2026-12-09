# Telemetry metadata validation performance

Kujo Pi prepares the exact field lists once per process. Replay still verifies the same keys, counts, types and metadata-only restrictions. The validator no longer rebuilds those lists for every record, usage object and reference.

Ten paired samples each validated 750 copies of a 64-record synthetic batch on Node 26.12.1 and Intel macOS. Against baseline 1ade3136e0e404bfd997099004fe0b6447acb92e, the median dropped from 523.83 ms to 274.71 ms, a 47.6% reduction. Both revisions accepted every well-formed batch and rejected the extra-field control. The benchmark uses only in-memory metadata.

The full offline release-readiness gate passed, including telemetry replay and pressure tests, the installed Pi host checks and package integrity checks.
