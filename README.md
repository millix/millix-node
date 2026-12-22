<h1 align="center">
  <br>
  <a href="#"><img src="https://github.com/millix/millix-wallet/blob/master/app/icon.png?raw=true" alt="millix node" width="200"></a>
  <br>
  millix node <small>v1.27.4</small>
  <br>
</h1>

## Main Features

- DAG-backed cryptocurrency
- Multiple wallet creation and management in-app
- Easy to send and receive transactions
- [BIP32](https://github.com/bitcoin/bips/blob/master/bip-0032.mediawiki) Hierarchical deterministic (HD) address generation and wallet backups
- Device-based security: all private keys are stored locally, not in the cloud
- Support for testnet
- Mnemonic ([BIP39](https://github.com/bitcoin/bips/blob/master/bip-0039.mediawiki)) support for wallet backups
- Support [macOS](?#), [Linux](?#), [Windows](?#) devices

## About millix

### Principles

- Currencies should not be created with debt.
- Currencies should operate at infinite scale.
- Currencies should work the same throughout the entire spectrum of transaction values.
- Currencies should be exchanged with no fee. 
- Currencies should be functional without carrying the weight of every previous transaction.
- Modern currencies should be at least as simple to use as primitive currencies.
- Implementing a digital currency into a process should be nearly the same effort as implementing paper cash into a process, where any additional difficulty implementing a digital currency is indisputably offset by benefits. 
- Simplicity at the edge is the only possible with equal simplicity in the foundation.
- Currencies are a product chosen by customers and supported by professionals. Customers and professionals require services and support.
- The cost of securing value can't exceed the value it secures.
- Decreasing a currency's value with inflation should not dilute the value of savers.
- Increasing a currency's market value should be proportionate to increases in its' fundamental value.
- Participants that increase fundamental value should be algorithmically incentivized. 


## Installation


## Install nodejs 16
```
 sudo apt update
 sudo apt -y install curl dirmngr apt-transport-https lsb-release ca-certificates build-essential
 curl -sL https://deb.nodesource.com/setup_16.x | sudo -E bash -
 sudo apt-get -y install nodejs
 node --version (check version: should be 16.x.x)
 ```
 
## Clone millix-node code
```
git clone https://github.com/millix/millix-node.git
````

## Run millix-node
```
npm install
sudo chmod +x run-millix-node.sh
sh run-millix-node.sh
```

## Normal and enterprise version

millix-node comes in two versions. They are the same node and speak the same protocol; they differ in where the ledger is kept.

| | normal version | enterprise version |
|---|---|---|
| ledger | SQLite files in the data folder | a MySQL server (8.4) |
| build | `npm run dist` → `dist/` | `npm run dist:enterprise` → `dist-enterprise/` |
| needs | nothing else | a MySQL server the node can reach |
| made for | a wallet, a node on a desktop or a small server | a large ledger, many clients at once, a database on a machine of its own |

The engine is one setting, `DATABASE_ENGINE` (`sqlite` or `mysql`). Each build starts with its own engine; a node run from source (`npm start`, `run-millix-node.sh`) starts with `sqlite`. Either can be told otherwise at start by environment:

| environment | |
|---|---|
| `MILLIX_DATABASE_ENGINE` | `sqlite` or `mysql` |
| `MILLIX_DATABASE_HOST` | the MySQL server (default `127.0.0.1`) |
| `MILLIX_DATABASE_PORT` | default `3306` |
| `MILLIX_DATABASE_SOCKET` | a socket file, in place of host and port |
| `MILLIX_DATABASE_USER` | default `millix` |
| `MILLIX_DATABASE_PASSWORD_FILE` | a file that holds the password and that only the node's user can read |
| `MILLIX_DATABASE_PASSWORD` | the password itself; it is never written to a log |
| `MILLIX_DATABASE_NAME` | the main database (default `millix`, on the test network `millix_testnet`) |
| `MILLIX_DATABASE_SSL` | `true`: an encrypted connection; `false`: none. A server on the same computer is reached encrypted by default |
| `MILLIX_DATABASE_SSL_CA` | the certificate authority's file: encrypted, and the server's certificate is checked |
| `MILLIX_DATABASE_CONNECTION_LIMIT` | connections to each database (default 10) |

### Setting up the enterprise version

On the MySQL server, once (the node's user may make and use every database whose name begins with `millix`, and nothing else):
```
CREATE USER 'millix'@'%' IDENTIFIED BY '<a password>';
GRANT ALL PRIVILEGES ON `millix%`.* TO 'millix'@'%';
SET PERSIST log_bin_trust_function_creators = 1;
```
The last line lets the node [go back to SQLite](#switching-a-node-between-sqlite-and-mysql) while it runs. Then build and start the node:
```
npm install
npm run dist:enterprise
cp -R dist-enterprise ~/millix-enterprise && echo '{"private": true}' > ~/millix-enterprise/package.json
echo '<a password>' > ~/millix-database-password && chmod 600 ~/millix-database-password
cd ~/millix-enterprise && MILLIX_DATABASE_HOST=<server> MILLIX_DATABASE_PASSWORD_FILE=~/millix-database-password node index.dist.js
```
The built folder runs on its own, as `dist/` does, started from inside it: it holds the scripts the node makes its databases from (`scripts/mysql`, `scripts/migration/mysql`).

Or from source: `MILLIX_DATABASE_ENGINE=mysql MILLIX_DATABASE_HOST=<server> MILLIX_DATABASE_PASSWORD_FILE=~/millix-database-password sh run-millix-node.sh`

At its first start the node makes its databases itself: the main database (`millix`), one for each shard (`millix_shard_…`) and one for the job engine (`millix_job_engine`), each from its schema (`scripts/mysql/schema`), then its stored procedures (`scripts/mysql/procedures`) and indexes (`scripts/mysql/indexes`). A later start finds them made and changes nothing. The node's keys stay in the data folder, as in the normal version. One node uses one set of databases: do not point two nodes at the same ones.

`docker/docker-compose.enterprise.yml` starts a MySQL server and a node that uses it.

### Switching a node between SQLite and MySQL

A node goes from SQLite to MySQL, and back, with its ledger, from the API (`private`, with the node's identity). Both builds can do both.

| call | |
|---|---|
| `get_database` `VR8QJBuBjjzxKW8d` | the engine, the ledger's size, whether the user was asked which to use (`asked`, false at a first run), the MySQL server kept (never its password), the old copy, and how far a switch is |
| `check_database_server` `EGRJNEFMsLzNq87h` | `p0` the server: whether the ledger can go there. Changes nothing |
| `switch_database` `BuNPbLwE5fIhdfI6` | `p0` `sqlite` or `mysql`, `p1` the server: begins the switch, answers at once |
| `cancel_database_switch` `Kh0JwRfD5m65UGye` | stops it; the node stays where it is |
| `delete_database_copy` `lElx5PURXq3UrqI3` | deletes the ledger the switch left behind |

The server is `{"host", "port", "socket", "user", "password", "database", "ssl", "ssl_ca"}`; what is left out takes the default in the table above. A refusal has a `reason` for a program and a sentence for the user.

1. The ledger is copied while the node runs. Triggers note each row the node writes meanwhile, and those rows are copied again until none is left. Every copied row is compared with its source.
2. The node ends itself, copies the last rows, compares the row counts and starts on the other engine. What started the node has to start it again, as Tangled does; a node started without `--pid-file` stays on and answers `needs_restart: true`.
3. The ledger it left stays as the old copy: the SQLite files in `database_old/` in the data folder, or the databases on the server.

Until step 2 is over the node is on the engine it had. A stop at any moment, a power cut included, loses nothing: the next start goes on, begins the copy again, or stays on the old engine.

The choice is kept in the data folder, in `database.json`, and the MySQL password in `database_password`, both readable by the node's user only. `MILLIX_DATABASE_ENGINE`, or `DATABASE_ENGINE` in `environment.js`, comes before it, and then the calls refuse to change it.

When the MySQL server does not answer at start, the node waits for it and answers the first three calls: `switch_database` then names where the server is now, or goes on with SQLite.

To go back to SQLite the node makes triggers in its MySQL databases. A server with its binary log on, which is MySQL's default, allows that to the node's user after this, once:
```
SET PERSIST log_bin_trust_function_creators = 1;
```
Without it `switch_database` refuses with the reason `triggers`; with `p2` `true` it copies the ledger while the node is stopped, and needs no trigger.

Not moved, because the node makes them again at every start: the job engine's database and the `config` table. The work queues and the validation proofs are SQLite files on both engines and stay where they are.

`scripts/mysql/import-sqlite.js --folder <its data folder>` copies the ledger of a stopped node into MySQL from the command line, for a node whose engine is set by environment.

### What the enterprise version does differently

- Every statement is written for MySQL, one repository at a time (`database/repositories/mysql`); nothing translates SQLite statements.
- A method of several statements is one stored procedure (`scripts/mysql/procedures`), sent as one call.
- The indexes are made from what MySQL's `EXPLAIN` shows each statement needs (`scripts/mysql/indexes`). `scripts/mysql/explain-check.js <repository>` explains every statement a repository's test sent against a ledger of 200,000 transactions and names any that reads a whole table.
- Balances are summed from the outputs, as in the normal version.
- The shards are databases on one server, so one statement can read across them.

### Tests

`npm test` runs on SQLite, and on MySQL with `MILLIX_DATABASE_ENGINE=mysql` and the settings above pointing at a test server. `test/engines` runs each repository on both engines on the same ledger and checks they answer the same. `test/engines/move.test.js` switches a ledger both ways while it is written to, and with the node killed at every stage; its first lines say what it needs.

## Node stat summary

`get_stat_summary` runs the wallet and ledger reads in parallel after checking the node identity. It waits up to 250 ms for uncached statistics. A slow read continues in the background and subsequent polls share it. The response uses the last completed value for that wallet or ledger, or `null` if no value is available yet. The unspent output count and both balances refresh together. A zero is a measured value.

The network, log and consensus counters remain available while those reads finish. The identity lookup has a separate five-second timeout. If it times out, the request fails without returning any statistics.

## Monitoring consensus

The node logs `[wallet-transaction-consensus-status] consensus backlog` at startup and once a minute while consensus is running. The same fields appear in `get_stat_summary` under `transaction.backlog`.

| Field | Meaning |
| --- | --- |
| `sampled_at_ms` | Unix time in milliseconds of the last successful count. A failed count leaves the previous sample in place. |
| `unstable` | Stored transaction headers with `is_stable = 0` across all open shards. Each stored copy counts once. |
| `eligible` | Candidates the wallet and general selectors can pick, excluding active, rejected and deferred IDs. Multiple matching wallet outputs count once per transaction per shard. |
| `active` | Local consensus rounds currently collecting votes. |
| `validator` | Inbound validation jobs. `active` counts all occupied slots, `background` counts those allowed to outlive their requesters, `limit` is the worker cap and `waiting` counts registered vacancy notifications. |
| `net_reduction_per_minute` | Change in stored unstable headers per minute between successful samples. Positive means the backlog shrank. The first sample has no rate yet. |
| `last_minute` | Rolling counts of new unstable headers (`received`), stable headers returned to validation (`reopened`) and headers made stable (`finalized`). The breakdown includes `valid`, `parent`, `invalid` and `double_spend`. |

`last_minute.net_reduction` is finalized minus received minus reopened. It tracks local activity, so shard moves, maintenance, other writers and differences in sampling time can cause it to differ from the measured rate. One double-spend finalization that reopens one dependent transaction leaves the total unchanged.

`transaction_validation_count` increases once a valid consensus decision has been verified on every stored copy. The wallet-specific unstable count tracks matching outputs and the legacy ledger counts refresh separately.

An inbound validation occupies one slot per transaction. Peers requesting the same payment during its validation window can join even when all slots are occupied. Each gets an acknowledgment and keeps its own deadline (15 seconds by default). A retry on the same connection updates the attempt ID without extending the deadline. Only connected requesters still within their deadlines receive the verdict.

The validator reserves one of its existing slots for requests with live peers. With the default limit of two, both slots can start ordinary or disputed checks. At most one dispute may continue in the background after a requester times out or the last requester disconnects. A fresh request for that payment can join the same check with its own deadline. Its background allowance remains occupied until completion.

When all background allowances are taken, a second dispute serves its existing requesters through their individual deadlines. After the original validation window it stops accepting new peers. Once the last requester leaves, the validator releases the slot, wakes one waiting peer if available and discards any late result. Each expired requester receives one `consensus_timeout`. With a single configured slot, all checks stop when their last requester leaves. A discarded dispute may need to be checked again on retry.

Run `node --require ./test/setup.js --test --test-force-exit benchmark/consensus-capacity.js` to compare two and four slots on a local test ledger. The benchmark simulates two expired peer deadlines and times validation of 24 ordinary payments while the retained disputes continue.

The validator keeps conclusive disputed and broken-chain decisions in memory for up to two hours from completion. Direct requests for independently proven ancestors can reuse their own verdicts from that walk. A stable shortcut, a competitor checked with an input omitted or a conclusion that depended on another branch cannot supply a standalone verdict. The decisions share a single evidence snapshot and expire or invalidate together. Ordinary decisions last up to 90 seconds. Memory hits and successful comparisons of a live entry never extend either lifetime.

The in-memory result cache holds up to 256 snapshots, 65,536 verdicts and 64 MiB of serialized evidence in total. A single proof can use the full 64 MiB. Under pressure it evicts expired and ordinary snapshots first. Large disputed walks use digests of the normalized records and flags alongside the exact spenders checked for each output. The cache skips proxy-backed decisions, time-sensitive rejections, incomplete or unreliable reads, timeouts and other abstentions. A missing transaction has its own two-second retry delay that a database write can end early.

When a peer joins or repeats a request after a possible write, the validator compares the records used by the group in batches before replying. This includes the payment, its funding history, any competitors and their funding, missing records, and the set of spenders for each exact output checked. Unrelated writes and unused prefetched records leave the result intact. A quiet database lets the validator skip the comparison. This optimization assumes writes go through the node's database pools. Direct edits from external tools can go undetected.

The validator can stop at a funding transaction with a current, independently proven verdict from a direct request or another payment. The new payment still has to prove its own input ownership, amounts and spend priority. The skipped history counts toward the depth limit. A local status flag or a partially checked chain cannot supply this shortcut.

The validator can reuse a proven `transaction_invalid`, `transaction_invalid_amount` or `transaction_double_spend` rejection. It reports the new payment's ID and preserves the original failing ID, reason and contested output. Reuse never renews the original two-hour deadline. If another input could change which spend wins, the validator checks the competing branches again. The existing stable funding rule still takes precedence.

The child decision references the original evidence, including competing spends and stable leaves. It expires no later than that evidence. A write triggers a comparison of the affected snapshots before reuse. If a later branch touches a skipped transaction or conflicts with one of its inputs, the validator retries the walk with funding shortcuts disabled. Evicting a snapshot also removes decisions that depend on it.

#### Competing spends

Before activation, the earlier transaction date won when two transactions spent the same output. The signer chooses that date, so on its own it cannot rank a spend revealed long after its competitor was finalized. The node guards against that case in three ways:

- It never writes a transaction stable while another transaction it has already finalized spends one of the same outputs, whatever its peers vote. The same check covers each unstable source that the write would make final. It logs `not finalized: a competing spend is already final` with both IDs and the output, and asks again five minutes later.
- It hibernates a transaction only after finalizing it, and only once 10 minutes have passed since it first saw the transaction. Its validation queue orders transactions by when it first saw them, then by date.
- The `ledger_audit` job reads each shard, about six pages of 5,000 inputs a minute. It logs the first 50 findings of each pass, as `[ledger-audit] output spent by more than one final transaction` or `[ledger-audit] input date is not the date of its source`. At the end of each pass, `[ledger-audit] pass complete` gives the totals. It changes nothing. For each output that more than one final transaction spends, it proposes the spend to keep and the spends to invalidate, ranked by the rules below as if none of them were final: a spend this node saw in time beats a late one, then the earliest date wins. A node that saw none of them in time, such as one that synced them later, proposes nothing (`keep` is null) and counts the output as `undecided`. The private API `get_ledger_audit_report` returns the last completed pass of each shard, with up to 1,000 of these plans, and the progress of the pass under way.

From `CONSENSUS_SPEND_RULES_ACTIVATION_DATE`, read on the node's own clock, validators rank competing spends by more than their dates:

1. A spend this node has finalized wins.
2. Next come spends the node first saw within `CONSENSUS_SPEND_SETTLE_WINDOW` (2 minutes) of their date, earliest date first.
3. A late spend wins only if every spend ranked above it is proven invalid. If every spend is late and none is final, the validator abstains with `peer_error`, leaving the decision to nodes that saw the spends in time.

Both networks default to **December 19, 2026 at 00:00 UTC** (Unix timestamp `1797638400`). Every node must use the same date, so the node never loads it from the config table. A node starting after this time applies the rules immediately.

After activation the validator also rejects an input whose stated source date (`output_transaction_date`) differs from its source's transaction date (`transaction_invalid`, `invalid input date`). The waiting period before a transaction's first consensus round increases from 30 seconds to two minutes after the node first sees it. The wallet's own transactions are exempt from the delay.

#### Rollout checks

1. Coordinate the release across validators. Verify the rules on the test network before deploying to the main network.
2. Once a pass completes, read `get_ledger_audit_report` on nodes that were online when the spends were made. Invalidate each plan's `invalidate` spends with `invalidate_transaction` on every node that holds them. Transactions that spend their outputs go back to validation. For an output undecided on one node, use the plan of a node that saw its spends in time.
3. Check `misdated`. Stable transactions are only validated again if a competing spend contests them, so focus on unstable or contested transactions.

#### Persistent rejection proofs

The node also saves independently proven rejections and the evidence needed to check them in `millix_validation_proofs.sqlite` in the node's data folder. SQLite and MySQL nodes both use this local file. Replying to a peer leaves the ledger's transaction status, stability and double-spend flags unchanged. The cache uses a separate private authentication key in `millix_validation_proofs.key`. Losing the key discards the old proofs. If the cache is unavailable the validator continues with memory and ordinary validation.

Set `CONSENSUS_VALIDATION_PROOF_CACHE_MIB` in `core/config/environment.js` before starting the node. The file grows as needed up to a default of 5 GiB (5,120 MiB) including indexes. Set it to `0` to disable persistent reads and writes. Proofs have no fixed disk expiry. The oldest groups are evicted first when the file reaches its limit. The write queue can hold up to 32 saves and 128 MiB including metadata and dependency IDs, subject to the configured disk budget. It can skip new saves under load.

The combined snapshots of one disk proof must fit the 64 MiB evidence limit to be restored. If a proof has more than 65,536 distinct funding sources, the validator can still check it for direct requests. It skips using that proof as a shortcut for other payments because the funding index is incomplete.

After a restart or memory eviction, a disk match occupies a normal validation slot. The node checks the network, validation rules and clock, then compares every referenced record and spender set in batches. A match starts a new two-hour memory window. A mismatch retires the stale proof. A write during the comparison forces fresh validation. Different payments still have to pass their own input and conflict checks.

Run `node --require ./test/setup.js --test --test-force-exit benchmark/consensus-rejections.js` to compare cold, disk and memory validation of the same 81-level rejected funding chain on SQLite.

#### Finalized consensus rejections

When the node's own round finalizes a double spend, or an invalid payment after every round voted invalid, it keeps any local proof it already has of that rejection. Recording the verdict changes only the payment's own stability and dispute flags, and those flags cannot change its own decision. The node rebases that one record, but only if its normalized body is unchanged and the ledger now carries the verdict just written. Decisions that depend on the payment, such as its children, are still invalidated. A proof from the payment's own walk keeps the ancestor verdicts proven with it.

The rebased proof stays in memory and cannot be shared until a comparison of every other record and spender set matches. That comparison happens on the next direct request or on a child's funding check. Only then does the proof reach the disk. The original reason, failing transaction, contested output and dependencies are kept. A new spend of a contested output, a change to the winning spend or its funding, or a damaged record leads to fresh validation, as for any cached decision.

Votes carry no evidence. If the node has no local proof, it starts no walk at finalization, so no validation slot is used. The next independent walk establishes the evidence once, and later requests reuse it while it matches.

The node remembers up to 4,096 of its own finalized rejections, and its proofs on disk record them. A proof counts as consensus-confirmed only while the stored payment still carries the verdict that the round wrote. A manual invalidation through the API forgets the decision. A flag written outside the round, or a payment later reset to pending, cannot confirm it. Such payments are always verified independently. Under memory pressure, confirmed proofs are evicted after ordinary and other disputed decisions. Each finalization logs `finalized rejection` with the outcome and `evidence` set to `rebased`, `discarded` or `none`.

#### Reuse during validation

Different payments can also share individual verified steps of a funding chain. Each validator keeps up to 8,192 steps and 8 MiB of serialized funding data for up to 90 seconds, separate from the completed decisions. A step covers one verified payload and, when its inputs were fully checked and uncontested, the absence of other spenders of those outputs. A previously stable ancestor may need further checks if another branch reveals a conflict.

After a possible write, the validator compares cached steps in batches. A changed record or a new competing spender invalidates the affected step. Other steps remain reusable, including those on either side of the change. Every new decision includes the funding records and spend checks it relied on. Ordinary decisions expire by the oldest reused step's deadline.

If the last requester times out before a dispute is detected, the validator releases the slot and saves eligible funding steps whose local checks finished before the deadline. The `fundingSaved` field in `validator timeout` counts newly saved steps. A retry checks the requested payment again and follows its funding chain, reusing those steps where possible. A timeout never supplies a vote or extends the lifetime of an existing step.

In `validator timeout` and `validation timing`, `background: true` indicates that a disputed walk received a background allowance. `releasedForCapacity: true` marks a timeout that freed a slot instead. The completion log reports how many verdicts the walk saved in `cachedVerdicts`, including the requested payment. `cacheSaveMs` measures time spent saving funding steps and results, including preparing a disk write. `cacheSkipReason` explains a skipped result. An oversized snapshot reports its encoded size in `cacheBytes` or a lower bound in `cacheMinBytes` when it already exceeds 64 MiB before encoding.

When no requester remains, a fresh validation can defer a comparison triggered by a late peer. `deferredRechecks` counts these cases. The result requires comparison before reuse. Comparisons required by restored decisions and funding shortcuts still run.

For slow individual SQLite statements, compare `waitMs` (queue time), `executionMs` (dispatch through reply) and `workerMs` (time inside the worker through the SQLite callback). A large gap between the last two includes message delivery and event loop delays.

Each `validation timing` line covers one payment. `requesters` counts admissions, excluding retries on the same connection. `rechecks` counts whole-payment comparisons. `fundingRechecks` counts funding records compared after possible writes, `fundingInvalidations` counts individual steps removed during those comparisons, and `fundingHits` counts reused records, including records covered by a complete proof. `fundingShortcuts` counts branches skipped using a positive verdict. `negativeFundingShortcuts` counts branches skipped using a proven rejection. Both counters include attempts later retried. `recheckMs` includes both types of comparisons. `restarts` counts walks repeated for a group already in progress. The `resultCache` field identifies how the validator answered. `consensus: true` appears when the rejection sent is confirmed by a decision from the node's own consensus round.

`diskProofReads` counts attempted proof loads, `diskProofHits` counts confirmed disk proofs used directly or for funding, and `diskProofInvalidations` counts stale proofs discarded during validation. `diskProofMs` measures time spent loading and authenticating the proof. Ledger comparisons contribute to `recheckMs`.

| `resultCache` | Work performed |
| --- | --- |
| `hit` | Replied immediately without a slot, database reads or signature checks. |
| `rechecked` | Confirmed the evidence in batches and reused the completed decision. |
| `invalidated` | Could not confirm a cached decision and ran validation again. |
| `miss` | Started a fresh validation for the requested ID. Individual funding steps can still be reused. |

After a validator declines with `capacity`, it becomes eligible again in five seconds, even after repeated declines. A matching vacancy notice can shorten that wait to as little as one second. The requester prefers announced vacancies and untried peers over retrying a full validator. `capacityHintRequests` counts requests sent using a notice and `capacityHintAccepted` counts how many the validator admitted. These counters appear in the round logs when used. Only a validation response can contribute a vote.

When a round needs one or two more votes and its pending requests cannot cover the gap, it gets first pick of eligible validators. `priorityRequests` counts requests sent on another payment's turn. The other payment can use any remaining peers immediately and gets the next eligible turn if it had to wait. Spare requests receive no priority. Existing requests keep their deadlines and no votes move between payments.

One consensus slot normally follows the ordinary queue. Additional slots prefer untried payments whose inputs all reference stable outputs on the same shard, with no invalid or double-spend flags on those outputs. After a stall the next selection also prefers settled inputs for one turn. A handoff from a payment blocked on missing funding or the depth limit makes the same preference. If no such payment is available, the ordinary queue still includes payments with pending, missing or cross-shard funding. Every selected payment goes through the usual verification and voting rules.

When no round has priority, a payment blocked on funding can share a vacancy notice with a payment selected for settled inputs that still needs a validator. A round already covered by votes and pending requests, or draining for a handoff, can share with any eligible round. The recipient checks the same connection, cooldown, version and voter exclusions. `sharedVacancies` counts requests sent this way.

For wallet payments and full-sync nodes, a local precheck that encounters a missing input can enqueue its transaction ID for ordinary sync. If the check reaches the validation depth limit, a separate lookup can follow up to 512 levels for at most one validation window to locate a missing input. Only one such lookup runs at a time. The node waits a minute before retrying the same boundary or missing ID. The log entry `funding sync requested` identifies the requested ID and the payment. The lookup supplies no vote, proof or decision. Validation keeps its configured depth limit.

When all slots are occupied and another eligible transaction is waiting, `draining stalled round` means the node has stopped sending new requests for one first round. The node chooses the stalled round with the fewest votes, breaking ties by age. Outstanding requests keep their deadlines. A new counted vote cancels the handoff.

* A round with no votes can yield after one validation window if a validator timed out, or after two windows for admission delays alone. The transaction goes through the usual retry delay. For one watchdog window after that delay, the scheduler remembers which transactions stalled so two retries cannot crowd out fresh work.
* A first round with one or two votes, below half the required voter count, can yield after two validation windows without a new vote.
* A first round with more than two votes can yield after the same wait if a validator timed out, at least three votes are still missing and an untried payment with settled funding is waiting. With 12 votes required, a stalled round at 8 votes can yield while one at 10 or 11 keeps collecting votes.
* `paused stalled round` and `resumed stalled round` identify the handoff. At most one round can pause. Fresh work gets one turn, then the next free slot goes to the paused round. It keeps its votes, validator exclusions and original watchdog deadline. Votes expire with the round.
* Every attempt that reaches the watchdog deadline counts as stalled, including later rounds and rounds that collected most of their votes. The scheduler retains this history for one watchdog window after the cooldown.

The node reads competing spenders' status and output flags in batches per shard. Ranking can reuse a batch within one walk while all tracked database write revisions stay unchanged. A write during a partial read forces a fresh read of the whole group. Finality checks before a decision use fresh reads.

In `validation timing`, `pairedFundingReads` counts funding reads that check shard zero and retrieve the attached shard's transaction in one SQLite query. `combinedFundingLookups` counts the subset that also checks both spend indexes for the current signed input. These lookups contribute to `lookups` and `pairedLookups`, with their time included in `readMs`. Compare `readMs` and `lookupMs` together across versions. Every walk checks competing spends, including spends marked invalid locally.

`signatures` counts signature checks performed for the group. `signatureMs` is part of `payloadMs`. `sharedSignatures` counts successful checks the validator reused for the same signing digest, public key and signature. Each validator can reuse up to 4,096 checks for 90 seconds from verification, including checks on common ancestors of different payments. Resetting consensus clears this history.

For cold requests, compare `validation timing` lines with `resultCache` set to `miss`, zero `fundingHits`, `fundingRechecks`, `sharedReads` and `sharedSignatures`, and similar `signatures`, `inputs` and `maxDepth`. The `verifier` field identifies the backend. On Node.js 18 or newer, installing optional dependencies lets the validator use `secp256k1-verify/native` when a matching binary is available. The builds include that binary in `build/`. If it cannot load at startup, verification uses the existing `secp256k1` package. Signing always uses the existing package.

On SQLite, a batch of funding transactions or competing spenders takes one query per shard when the worker can read the address table. `readBatches` counts groups of IDs requested by the validator. It can take multiple queries to find those IDs across shards.

On SQLite pools with multiple workers, wallet sync, spend queue and checkup pages share one background reader at a time. Foreground reads can pass a waiting page for up to 50 ms when a reader is available. Wallet sync reads 64 rows per page and spend queue backfill reads 32. Full scans may take longer under load.

SQLite slow-operation logs identify the database and job. Repeated `running` entries for the same job show cumulative elapsed time. The `maintenance` field distinguishes wallet sync pages (`walletSyncOutputs` and `walletSyncInputs`), validation reads (`validationTransaction`, `validationMetadata` and `competingInputs`), `checkup`, `spendQueuePage` and `consensusBacklog`. Failed locks include the SQLite error code.

## How to Contribute

Anyone and everyone is welcome to contribute. Please take a moment to review the [guidelines for contributing](CONTRIBUTING.md).

- [bug reports](CONTRIBUTING.md#bugs)
- [feature requests](CONTRIBUTING.md#features)
- [pull requests](CONTRIBUTING.md#pull-requests)

### getting started 

1. Clone repo and create a new branch: `$ git checkout git@github.com:millix/millix-node.git -b <<name_for_new_branch>>`.
2. Make changes and test
3. Submit Pull Request with comprehensive description of changes

## run in testnet
update core/config/environment.js and set test mode to true
```
environment['MODE_TEST_NETWORK']          = false;
```

## Release Schedules

Copay uses the `MAJOR.MINOR.BATCH` convention for versioning. Any release that adds features should modify the MINOR or MAJOR number.

### Bug Fixing Releases

We release bug fixes as soon as possible for all platforms. There is no coordination so all platforms are updated at the same time.

## Support

Please see [Support requests](CONTRIBUTING.md#support)

## License

Copay is released under the MIT License. Please refer to the [LICENSE](LICENSE) file that accompanies this project for more information including complete terms and conditions.
