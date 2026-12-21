// Every earlier text of the nine files of the tax chain (db/0724-db/0732) that an earlier head of PR #39 carried, by sha256 of the whole file.
// These texts ran only on disposable lane and CI databases (docs/migrations.md "Deploy contract for 0724-0732"): a ledger that records one of
// them belongs to such a database, and the runner and the preflight tell its operator to re-seed it. A recorded checksum not listed here proves
// nothing about which side is obsolete, so it never earns that advice. This is NOT a replay-revisions list (migration-replay-revisions.ts): the
// runner accepts none of these texts and recovers nothing. obsolete-lane-revisions.test.ts holds the list literally and derives it from git history up to
// the pinned commit 82216484 only: the set is frozen, so a later in-place edit never adds the merged text.
export const obsoleteLaneRevisions: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["0724_tax_recalculation.sql", new Set([
    "70c003185218b7ba4d088d09baed8ac28b0b3d0aa06efcca57d8a682191c371d",
    "79eef01d9b52470c4e8438b7a4973350789f5deec839f9d2d50f966a9d1a0f3a",
    "ed907676bbb5774f42bde04730ccd0d5f58b44d9f915bac43c5b82ad6c46dd43",
  ])],
  ["0725_tax_settlement.sql", new Set([
    "413248d99f511c1c9d9678bb383976aa2a41ee5bd36ac81d967620ea7e96ae52",
  ])],
  ["0726_tax_settlement_payments.sql", new Set([
    "2d83e8fd6a7e8776a32c53591bc6a884dc6c00e536ef8bc50d16d7eb6d9f1bb0",
    "b6bf3ed0917a39cbf56e24ce6bdfec8a4bf6185d54c4581b322b452715ea5a1d",
  ])],
  ["0727_tax_snapshot_recovery.sql", new Set([
    "2966c23e48a7a0d94b7360478067716ad032d1d3158b3bd4759fd0ca1a1adf63",
    "3c8d241396071465c0b730d7880534e7b523b972f07beb75977f116d210929c3",
    "a2643c14666bb069474e3e9a56a346368cc61f9f96f7d0e8b9e238141f5cc802",
    "a946c349f213e8aff974e4379834b949adceaf098b4d229f8dc3d9c54f179184",
  ])],
  ["0728_renewal_tax_recovery.sql", new Set([
    "a601ed5bb78a4b60526e01ac04f5a4f714ea5bfa26aa3c2e1fb42407f2184bc6",
    "f57b9377498ab1c19cfd9c5a5c25524faea1f34cbefd755751784fd0e14108a6",
  ])],
  ["0729_edit_tax_transfers.sql", new Set([
    "14bc2944f1727f6b847a31e701b722ba7c09d36373b7549c737aec3839a1a73f",
    "69a34794c5f70c8e69677eca570e4a3939985f03b32055909345ac65c043fe19",
  ])],
  ["0730_refund_event_lookup.sql", new Set([
    "1ccd3f588b9ac11394be5b1d1287b3e66fa3678416e8b6ce6b310faf9595c68d",
  ])],
  ["0731_base_refund_write_seq.sql", new Set()],
  ["0732_money_timeline_seq.sql", new Set([
    "000aa17036cfb9788bbc953e368963bea94c7bd2665fe6c5a660c91528fa382a",
    "02ab55a8e5a99d3c58364246c5bb705f9de8d68de9effa12fb07682e9426b795",
    "0c2191fc5d93cf704537c69ad0505d12d406ffe93d95103f2f19178d416b147e",
    "0d58c850d378b577c7d53b81906077f730c03060d7bb147ab146db12c5cc2939",
    "2321d04b7cf547495628e24268e81c4a90f4228612319ef4e0b0acb0649a64f1",
    "25080e3e2cee4cfe2b53455d95230f74eadcc6d3bb9b6ab71910b768972e4267",
    "59a0266d34cdb55fafea11c4ccecfaf4ed794d9c353bf7973fb4b6bc32725da4",
    "5a53073bf9ede4d7a43ecb47f4bfc8f9fbe53f9ef2f6151c2798f0f5191e55b6",
    "694364a136deafb2e6ffebb9057ed191c15fb3c96fdafdc99bcaf79e1e1e820d",
    "79917c69b46fd8be16a608d32d7db943f92f0c5b26fecc276ee687634989ebe0",
    "7f5d11634ffe108034d00b963d4b790eea6caeba04f272cfa0efab3d83a7c914",
    "a09764d46908d8a3fbaa2ce1fdd1bff13bd1cf2a36b12ede0a187d4b8c72c38f",
    "b1943f18b53148b89ba5f341270e20f7cff810f3c21a9ee1e563aee6aefeb984",
    "bcb15f704a090403717a68cdf22c6b88452775093de00204957c1e7b263217cd",
    "de2134bc28c8e0f8fc17293e1a93583c7ea5a4a487091c0d3092e5d5b89f4cfc",
    "fd660ac8da053e8478e508d385aecf4fa8bd3b1901dc528f3fafcd8dc67ab30d",
  ])],
]);
