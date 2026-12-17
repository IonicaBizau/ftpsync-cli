import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseConnection } from '../src/connection.js';

const cases = [
  ['ssh -p 65002 user@203.0.113.7',
    { protocol: 'sftp', host: '203.0.113.7', port: 65002, user: 'user' }],
  ['$ ssh user@203.0.113.7 -p 65002',
    { protocol: 'sftp', host: '203.0.113.7', port: 65002, user: 'user' }],
  ['sftp -P 2222 -i ~/.ssh/key me@example.com',
    { protocol: 'sftp', host: 'example.com', port: 2222, user: 'me', privateKey: '~/.ssh/key' }],
  ['ssh -o Port=2200 -l deploy example.com',
    { protocol: 'sftp', host: 'example.com', port: 2200, user: 'deploy' }],
  ['sftp://me@example.com:2222/var/www',
    { protocol: 'sftp', host: 'example.com', port: 2222, user: 'me', remoteDir: '/var/www' }],
  ['ftp://me:p%40ss@ftp.example.com',
    { protocol: 'ftp', host: 'ftp.example.com', user: 'me', password: 'p@ss' }],
  ['lftp -u me,secret -p 2121 ftp.example.com',
    { protocol: 'ftp', host: 'ftp.example.com', port: 2121, user: 'me', password: 'secret' }],
  ['me@example.com:/var/www',
    { protocol: 'sftp', host: 'example.com', user: 'me', remoteDir: '/var/www' }],
  ['ftp.example.com 21', { protocol: 'ftp', host: 'ftp.example.com', port: 21 }],
  ['Host: ftp.example.com\nUsername: me\nPort: 21\nPassword: hunter2',
    { protocol: 'ftp', host: 'ftp.example.com', port: 21, user: 'me', password: 'hunter2' }],
  ['FTP Server: 203.0.113.7   FTP Username: u1   Port: 21',
    { protocol: 'ftp', host: '203.0.113.7', port: 21, user: 'u1' }],
  ['ssh -i "my key.pem" ubuntu@ec2-1-2-3-4.compute.amazonaws.com',
    { protocol: 'sftp', host: 'ec2-1-2-3-4.compute.amazonaws.com', user: 'ubuntu', privateKey: 'my key.pem' }],
  ['example.com', { host: 'example.com' }],
];

for (const [text, expected] of cases) {
  test(`parses ${JSON.stringify(text)}`, () => {
    assert.deepEqual(parseConnection(text), expected);
  });
}
