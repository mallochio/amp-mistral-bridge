import {test} from 'node:test';
import assert from 'node:assert/strict';
import {publishToolsBeforeSession} from '../src/bridge.mjs';

test('each ACP session advertises its own tools before the upstream session starts',async()=>{
  const observed=[];
  let release;
  const gate=new Promise(resolve=>{release=resolve});
  const provider={
    bridge:{async openScope(){
      await Promise.resolve();
      return {tools:[],setTools(tools){this.tools=tools}};
    }},
    async runTurn(args){
      const scope=await this.bridge.openScope();
      const advertised=structuredClone(scope.tools);
      await gate;
      observed.push({requested:args.tools,advertised});
    }
  };
  publishToolsBeforeSession(provider);
  const first={name:'first',description:'First tool',parameters:{type:'object'}};
  const second={name:'second',description:'Second tool',parameters:{type:'object'}};
  const turns=Promise.all([provider.runTurn({tools:[first]}),provider.runTurn({tools:[second]})]);
  release();
  await turns;
  assert.equal(observed.length,2);
  for(const turn of observed)assert.deepEqual(turn.advertised,turn.requested);
});
