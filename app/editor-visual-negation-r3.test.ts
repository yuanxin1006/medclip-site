import {strict as assert} from 'node:assert';import {test} from 'node:test';import {observationOverlap} from './editor-local-video-search.ts';
test('actual provider negative list cannot establish clinical evidence',()=>{
 const negative='该场景未呈现背部皮肤、听诊、问诊、嗅诊、测血压相关内容。';
 for(const subject of ['背部皮肤','听诊','问诊','嗅诊','测血压'])assert.equal(observationOverlap(subject,negative),0,subject);
 for(const wording of ['未展示问诊','未出现问诊','无法判断是否在问诊','不能确认问诊','不确定是否问诊'])assert.equal(observationOverlap('问诊',wording),0,wording);
 assert.equal(observationOverlap('背部皮肤','一名男性侧身坐姿，露出肩颈与背部皮肤。'),1);
 assert.ok(observationOverlap('问诊','一名医生正在询问病情。')>0);
});
