export {
  ProverConsentDeclinedError,
  ProverConsentRecordError,
  proverDisclosure,
  storeConsentRecord,
  withProverConsent,
  type AcceptedDisclosure,
  type ConsentAnswer,
  type ConsentRecord,
  type ProverConsentOptions,
  type ProverDisclosure,
} from '@midnight-ntwrk/mn-passport-core';
export { accountConsentRecord } from './consent.js';
export {
  PasskeyError,
  createPasskey,
  passkeyProvider,
  passkeySigner,
  type CreatedPasskey,
  type Passkey,
  type PasskeyPrf,
  type PasskeyProvider,
  type PasskeyReason,
  type PasskeySite,
} from './passkey.js';
export { grantSpendCircuits, planBirth, WaveTooLargeError } from './deploy/plan.js';
export type { BirthPlan, BirthPlanOptions, WaveKind, WavePrice } from './deploy/plan.js';
export { createWavePrice } from './deploy/price.js';
export type { Ledger, WavePriceOptions } from './deploy/price.js';
export {
  AuthorityKeyMismatchError,
  DeviceKeyLostError,
  PrfUnavailableError,
} from './kernel/index.js';
export type { PrfInputs, PrfResult } from './kernel/index.js';
export { openAuthority, openViewing, ViewingWrapError } from './deploy/birth.js';
export type { AccBirthModule, BirthOptions, SessionPasskey } from './deploy/birth.js';
export { Kernel, SecretHandle } from './kernel/index.js';
export type { AuthorityKey } from './kernel/index.js';
export { DeployRecordInvalidError, loadRecord } from './deploy/record.js';
export type { ActivationApproval, SignedBirthRecord } from './deploy/record.js';
export {
  discardPendingPasskey,
  openSignedBirth,
  prepareSignedBirth,
  registerPasskey,
} from './deploy/signed-birth.js';
export type {
  AccSignedBirthModule,
  OpenSignedBirthOptions,
  RegisterOptions,
  SignedBirth,
  SignedBirthOptions,
} from './deploy/signed-birth.js';
export type { BootstrapNetwork } from './deploy/signed-boot.js';
export { signedActivationCall } from './deploy/activate.js';
export type { ActivationOptions, SignedActivationOptions } from './deploy/activate.js';
export { runBirth } from './deploy/run.js';
export type { DeployProgress, RunOptions } from './deploy/run.js';
export {
  AccountExistsError,
  AccountMismatchError,
  assertNoAccount,
  lookupAccount,
  saveRecord,
} from './account.js';
export type { AccLookupModule, AccountLedger, AccountLookup, LookupOptions } from './account.js';
export { findAccountByPasskey } from './find-account.js';
export type { FindOptions, PasskeyAccount } from './find-account.js';
export { AuthorityRetiredError, planAddition, readCircuitSets } from './deploy/add.js';
export type { AdditionOptions, CircuitSets } from './deploy/add.js';
export {
  AgentRequestRefusedError,
  agentGrantIssue,
  issueAgentGrant,
  memoryNonces,
} from './agent-grant.js';
export type {
  AgentGrantApproval,
  AgentGrantsInput,
  AgentRequestRefusal,
  IssuedAgentGrant,
  UsedNonces,
} from './agent-grant.js';
export { grantsToReplace, issueGrant } from './grant.js';
export type {
  AccGrantModule,
  GranteeKey,
  GrantIssue,
  GrantReplaceInput,
  GrantsInput,
  IssuedGrant,
} from './grant.js';
export {
  BackupKeyRefusedError,
  BackupMetadataMismatchError,
  enrollBackupKey,
  k256Signer,
  readBackupKey,
} from './backup-key.js';
export type {
  AccK256Module,
  BackupKeyInput,
  BackupKeyReason,
  BackupKeyState,
  EnrollOptions,
  K256KeyProvider,
  KeyIsolation,
} from './backup-key.js';
