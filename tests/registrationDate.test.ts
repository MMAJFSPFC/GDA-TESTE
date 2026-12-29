import {test} from 'node:test';
import assert from 'node:assert/strict';
import {registrationDate} from '../server/registrationDate.ts';
test('cadastro usa Brasília inclusive na virada de dia UTC',()=>{
 assert.equal(registrationDate('2026-12-10T00:30:00Z'),'2026-12-09');
 assert.equal(registrationDate('2026-12-10T13:30:00Z'),'2026-12-10');
 assert.equal(registrationDate('2026-12-10T00:30:00-03:00'),'2026-12-10');
 assert.equal(registrationDate('', '2026-01-01'),'2026-01-01');
 assert.equal(registrationDate('invalid', '2026-01-01'),'2026-01-01');
});
