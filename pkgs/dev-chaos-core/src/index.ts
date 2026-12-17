// index.ts —— dev-chaos 的对外出口（CLI 与测试都从这里取）。

export { startChaosProxy, type ChaosTrigger, type ProxyOptions, type RunningProxy } from './proxy';
export { startReplay, type ReplayOptions, type RunningReplay } from './replay';
export {
    classify,
    listCases,
    pruneCases,
    readCase,
    writeCase,
    casePath,
    type CaseKind,
    type CaseResponse,
    type ChaosCase,
    type PruneOptions,
} from './case';
export {
    describeFaults,
    faultForRequest,
    parseDuration,
    parseFault,
    parseFaults,
    type ChaosOptions,
    type FaultSpec,
} from './spec';
export { startControlClient, type ControlState } from './control';
export { uiHtml } from './ui';
export { TEST_CASES, findCase, type CaseInjection, type TestCase } from './cases';
export { isProductCase, productCaseToChaosCase, type ImportOutcome, type ProductCase } from './import';
