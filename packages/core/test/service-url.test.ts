import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkServiceUrl } from '@midnight-ntwrk/mn-passport-core';

test('a service URL is https:, or http: on a loopback host, with no user info, query, or fragment', () => {
  for (const url of [
    'https://svc.example/v1/',
    'http://localhost:6300',
    'http://127.0.0.1:6300/x',
    'http://[::1]:6300',
  ]) {
    assert.equal(checkServiceUrl('url', url), url);
  }
  for (const url of [
    'http://svc.example',
    'http://localhost.example',
    'ftp://svc.example',
    'wss://svc.example',
    'https://user:secret@svc.example',
    'https://user@svc.example',
    'https://svc.example/?apikey=secret',
    'https://svc.example/?',
    'https://svc.example/#x',
    'https://svc.example/#',
    'https://svc.example/a b',
    ' https://svc.example',
    'http://local\nhost:6300',
    'https://',
    'svc.example',
  ]) {
    assert.throws(() => checkServiceUrl('url', url), TypeError, JSON.stringify(url));
  }
});

test('a socket URL is wss:, or ws: on a loopback host, with the same limits', () => {
  for (const url of ['wss://svc.example/ws', 'ws://localhost:8088/ws', 'ws://[::1]:8088']) {
    assert.equal(checkServiceUrl('url', url, 'socket'), url);
  }
  for (const url of [
    'ws://svc.example/ws',
    'https://svc.example/ws',
    'wss://user:pw@svc.example',
    'wss://svc.example/ws?apikey=secret',
  ]) {
    assert.throws(() => checkServiceUrl('url', url, 'socket'), TypeError, url);
  }
});

test('the refusal names the option and never shows the URL', () => {
  assert.throws(
    () => checkServiceUrl('indexerUrl', 'https://svc.example/?apikey=KEY-SECRET'),
    (error: Error) =>
      error.message.startsWith('indexerUrl ') && !error.message.includes('KEY-SECRET'),
  );
});

test('a node URL takes either family, with the same limits', () => {
  for (const url of [
    'https://node.example',
    'wss://node.example',
    'ws://127.0.0.1:9944',
    'http://localhost:9944',
  ]) {
    assert.equal(checkServiceUrl('url', url, 'either'), url);
  }
  for (const url of [
    'ws://node.example',
    'http://node.example',
    'wss://node.example/?apikey=k',
    'ftp://node.example',
  ]) {
    assert.throws(() => checkServiceUrl('url', url, 'either'), TypeError, url);
  }
});
