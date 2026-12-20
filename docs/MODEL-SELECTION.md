# Model Selection Guide

> Which AI model to use for each type of task when building ChatDS.
> Based on Arena rankings, benchmark data, and cost analysis (December 2026).

---

## Available Models (Mistral-Hosted)

| Model | Tier | Strengths | Weaknesses |
|-------|------|-----------|------------|
| Mistral Large 4 | Flagship | Reasoning, architecture, math | Cost |
| Mistral 5 Flash | Mid | Fast, good context, implementation | Edge cases |
| Mistral 5 Nano | Small | Speed, cost | Complex logic |
| GLM-5.3 | Flagship (hosted) | Coding, fresh perspective | Less context with project |
| GLM-5.3 Flash | Mid (hosted) | Fast coding | Same as above |
| DeepSeek V4.1 Flash | Budget (hosted) | Coding (wins SWE-sweep), 38x cheaper | Math/science reasoning |

---

## Benchmark Data: DeepSeek V4.1 Flash vs Claude Opus 5.5

| Benchmark | DeepSeek V4.1 | Opus 5.5 | Gap |
|-----------|---------------|----------|-----|
| Terminal-Bench 4.1 | 61.1 | 66.4 | -5.3 |
| Terminal-Bench-Science | 46.5 | 63.3 | -16.8 |
| **SWE-sweep** | **13.1** | **10.1** | **+3.0 (DeepSeek wins)** |
| OSWorld V2.1 | 83.3 | 87.2 | -3.9 |
| THU-ResearchMath | 65.7 | 81.3 | -15.6 |

**Cost per 1B tokens** (agent workload, 97.6% cache-read):
- DeepSeek V4.1 Flash: **$11.53** (off-peak)
- Claude Opus 5.5: **~$594.88**
- **Gap: 38-51x cheaper**

---

## Recommended Model by Task

| Task | Model | Reason |
|------|-------|--------|
| **Architecture decisions** | Mistral Large 4 | Deep reasoning, trade-off analysis |
| **Phase plan review** | Mistral Large 4 | Catch spec issues before coding |
| **Phase 3 (Markdown parser)** | Mistral Large 4 | Highest complexity, math/reasoning gap matters |
| **Phase 6 (streaming races)** | Mistral Large 4 | Concurrency reasoning |
| **General implementation** | DeepSeek V4.1 Flash | Wins SWE-sweep, 38x cheaper |
| **CRUD endpoints** | DeepSeek V4.1 Flash | Well-defined, high-volume |
| **UI components** | Mistral 5 Flash | Has project context from planning |
| **Test writing** | DeepSeek V4.1 Flash | Cheap, fast, sufficient quality |
| **Code review** | Alternate: GLM-5.3 / Mistral 5 Flash | Cross-model catches more bugs |
| **Debugging (simple)** | DeepSeek V4.1 Flash | Terminal-Bench 61.1 is respectable |
| **Debugging (complex)** | Mistral Large 4 | Math/reasoning gap matters |
| **Documentation** | Mistral 5 Nano | Simple, well-defined task |
| **Boilerplate/config** | Mistral 5 Nano | Cheapest option sufficient |

---

## Cost-Optimized Strategy

```
20% of tasks → Mistral Large 4  (architecture, parser, complex debugging)
60% of tasks → DeepSeek V4.1 Flash  (implementation, tests, simple debug)
20% of tasks → Mistral 5 Nano  (docs, boilerplate, formatting)
```

### Estimated Cost for Full Project (14 phases)

| Approach | Est. Cost |
|----------|-----------|
| All Mistral Large 4 | ~$300-500 |
| All Mistral 5 Flash | ~$150-250 |
| All DeepSeek V4.1 | ~$30-60 |
| **Recommended mix** | **~$50-80** |

---

## Cross-Model Review Pattern

Always review with a different model than the one that wrote the code:

| Writer | Reviewer |
|--------|----------|
| Mistral Large 4 | DeepSeek V4.1 Flash |
| DeepSeek V4.1 Flash | Mistral 5 Flash or GLM-5.3 |
| Mistral 5 Flash | GLM-5.3 |
| GLM-5.3 | Mistral 5 Flash |

Different models have different blind spots. Cross-review catches more issues than self-review.

---

## Autonomous Operation

The AI should work without stopping to ask questions. See `VIBE.md` §4 and contracts §10 for the autonomous operation policy. When facing uncovered decisions:
1. Pick the option most consistent with project principles
2. Document the choice in the phase report
3. Default to simpler/more conservative when uncertain
4. Only stop for genuine spec conflicts

---

## References

- Arena/AI leaderboard data (December 2026)
- DeepSeek V4.1 Flash model card (Hugging Face, Dec 14 2026)
- r/DeepSeek cost analysis post (Dec 2026)
- CloudZero Claude Opus pricing analysis (Oct 2026)
