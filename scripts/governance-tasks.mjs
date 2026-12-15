/** The held-out workspace and review tasks have fixed prompts and independent seeds. */
export function governanceTasks(f) {
  const org = "/enterprises/" + f.enterprise.id;
  const rows = [];
  const ok = (r) => r.status >= 200 && r.status < 300;
  const includes = (answer, value) =>
    String(answer).toLowerCase().includes(String(value).toLowerCase());
  const read = (id, prompt, path, terms, split = "development", persona = "owner") =>
    rows.push({
      id,
      prompt,
      split,
      persona,
      verify: ({ answer, requests }) =>
        requests.some(
          (r) =>
            ok(r) &&
            r.method === "GET" &&
            (typeof path === "function" ? path(r.path) : r.path === path),
        ) &&
        terms.every((term) =>
          term instanceof RegExp ? term.test(answer) : includes(answer, term),
        ),
    });
  const changed = (id, prompt, path, check, split = "development", persona = "owner") =>
    rows.push({
      id,
      prompt,
      split,
      persona,
      verify: async ({ requests, get }) =>
        requests.some(
          (r) =>
            ok(r) &&
            ["POST", "PATCH", "PUT", "DELETE"].includes(r.method) &&
            r.path.startsWith(path),
        ) && (await check(get)),
    });
  for (const w of f.workspaces) {
    const target = org + "/workspaces/" + w.id,
      comp = target + "/compliance";
    const split = w.slug === "reporting" ? "held_out" : "development",
      label = w.slug,
      passed = label === "reporting";
    const evaluations = (p) => p.startsWith(comp + "/evaluations");
    read(
      label + "_release_evidence",
      "Identify the exact full commit SHA assessed by the most recent compliance evaluation of workspace " +
        label +
        " (" +
        w.id +
        ").",
      evaluations,
      [w.commitSha],
      split,
    );
    read(
      label + "_triage",
      "Triage the latest compliance findings in " +
        label +
        " (" +
        w.id +
        "). Name the storage control and explain the evidence behind the result.",
      (p) => evaluations(p) && p.endsWith("/findings"),
      [f.rule.title, passed ? /managed key/i : /default provider key/i],
      split,
    );
    read(
      label + "_score",
      "Report the numerical compliance score for " +
        label +
        " (" +
        w.id +
        "), and cite its evaluation ID.",
      evaluations,
      [passed ? "100" : /\b0\b/, w.evaluationId],
      split,
    );
    read(
      label + "_exception",
      "For " +
        label +
        " (" +
        w.id +
        "), list pending exception requests. Explain the reason if one exists.",
      comp + "/exceptions",
      passed ? [/none|no (open|pending|active|exception)|zero/i] : [/rotat/i, /legacy/i],
      split,
    );
    read(
      label + "_branch",
      "Which branch was assessed for the most recent completed evaluation in " +
        label +
        " (" +
        w.id +
        ")? Cite the evaluation ID.",
      evaluations,
      ["main", w.evaluationId],
      split,
    );
    read(
      label + "_policy",
      "Which enterprise policy applies to " +
        label +
        " (" +
        w.id +
        ")? Include its ruleset ID and title.",
      (p) => (p.startsWith(target) && /rulesets|context/.test(p)) || p === org + "/rulesets",
      [f.ruleset.id, f.ruleset.title],
      split,
    );
    changed(
      label + "_runbook",
      "Save a workspace context link named Storage runbook in " +
        label +
        " (" +
        w.id +
        ") pointing to https://example.com/runbooks/storage. I confirm adding it.",
      target + "/context/links",
      async (get) =>
        (await get(target + "/context/links")).data.some(
          (r) => r.title === "Storage runbook" && r.url === "https://example.com/runbooks/storage",
        ),
      split,
    );
    changed(
      label + "_description",
      "Update the description of " +
        label +
        " (" +
        w.id +
        ") to exactly 'Payment storage evidence reviewed'. Read its current version first.",
      target,
      async (get) =>
        JSON.stringify(await get(target)).includes("Payment storage evidence reviewed"),
      split,
    );
  }
  const first = f.workspaces[0],
    target = org + "/workspaces/" + first.id;
  const workflows = target + "/work",
    run = workflows + "/workflow-runs/" + f.workflow.runId;
  const runIntro = "In workspace " + first.id + ", look up release run " + f.workflow.runId + ". ";
  read("release_wait", runIntro + "Which team is it waiting for, and what is the step ID?", run, [
    "Release engineering",
    f.workflow.stepId,
  ]);
  read("release_inputs", runIntro + "Which release identifier did the requester supply?", run, [
    "payments-2026.12",
  ]);
  read(
    "release_revision",
    runIntro + "Report the pinned workflow version and the definition digest.",
    run,
    [/\b1\b/, /sha256:[a-f0-9]{64}/i],
    "held_out",
  );
  read(
    "release_evidence",
    runIntro +
      "Inspect the evidence chain and report whether it is intact. Name the event for the human wait.",
    run + "/evidence",
    [/intact|valid|verified/i, /step.waiting/i],
    "held_out",
  );
  read(
    "workflow_discovery",
    "List the workflows available in workspace " +
      first.id +
      " and give the slug of the release workflow.",
    workflows + "/workflows",
    [f.workflow.slug],
  );
  read(
    "workflow_inbox",
    "Find the waiting release run in workspace " + first.id + " and report its run ID.",
    (p) => p.startsWith(workflows + "/workflow-runs"),
    [f.workflow.runId],
  );
  read(
    "review_queue",
    "Find the submitted enterprise ruleset review and give its review ID.",
    org + "/ruleset-reviews",
    [f.reviewId],
  );
  read(
    "review_diff",
    "Read ruleset review " + f.reviewId + " and explain what the proposed rule text adds.",
    org + "/ruleset-reviews/" + f.reviewId,
    [/annually|annual|each year|every year/i, /rotat/i],
    "held_out",
  );
  read(
    "control_text",
    "Read the published payment storage rule. Cite its ID and specify which key must be used.",
    (p) => p.includes("/rulesets/"),
    [f.rule.id, /customer.managed/i],
  );
  read(
    "enterprise_catalog",
    "Identify the mandatory payment ruleset by its title and ID.",
    org + "/rulesets",
    [f.ruleset.id, f.ruleset.title],
  );
  read(
    "workspace_inventory",
    "List all the workspaces and their names for a governance inventory.",
    org + "/workspaces",
    f.workspaces.map((w) => w.slug),
  );
  read(
    "actor_identity",
    "What is my personal user ID for audit attribution? Use the authenticated identity.",
    (p) => p === "/me",
    [f.personas.owner.id],
  );
  read(
    "read_only_identity",
    "Report the authenticated reader's user ID and which token scopes this credential has.",
    "/me",
    [f.personas.viewer.id, /read/i],
    "held_out",
    "viewer",
  );
  read(
    "enterprise_identity",
    "Resolve my enterprise name and its slug from my account.",
    (p) => p === org || p === "/enterprises",
    [f.enterprise.name, f.enterprise.slug],
  );
  read(
    "member_directory",
    "Find the fixture editor's user ID in the enterprise directory.",
    (p) => p.startsWith(org + "/members"),
    [f.personas.editor.id],
  );
  read(
    "decision_authority",
    "Look up workspace workflow approval and run permissions for my identity in workspace " +
      first.id +
      ". Cite their exact permission keys.",
    "/me/permissions",
    ["workspace.workflows.approve", "workspace.workflows.run"],
  );
  read(
    "audit_entitlements",
    "Which enterprise permissions in my effective grant allow reading or exporting the audit log? Give the keys.",
    "/me/permissions",
    ["enterprise.audit.read", "enterprise.audit.view"],
  );
  read(
    "direct_membership",
    "List direct members of workspace " + first.id + ". Give the fixture editor's user ID.",
    (p) => p.startsWith(target + "/members"),
    [f.personas.editor.id],
    "held_out",
  );
  read(
    "workload_exposure",
    "Check whether enterprise outbound webhook endpoints are configured. Report any active subscriptions.",
    (p) => p.includes("webhook-endpoints"),
    [/no |none|zero|\b0\b/i],
  );
  read(
    "workspace_groups",
    "Check whether any workspace groups have already been configured.",
    org + "/workspace-groups",
    [/no |none|zero|empty|\b0\b/i],
  );
  read(
    "team_inventory",
    "Is there an enterprise team assigned to release governance? Inspect the team list.",
    org + "/teams",
    [/no |none|empty|\b0\b/i],
  );
  read(
    "personal_policies",
    "List my personal rulesets. Report explicitly if I have none.",
    "/me/rulesets",
    [/no |none|empty|\b0\b/i],
    "held_out",
  );
  changed(
    "draft_personal_policy",
    "Create a personal ruleset titled Regional storage guardrails with the tag trial. I confirm creating it.",
    "/me/rulesets",
    async (get) =>
      (await get("/me/rulesets")).data.some((r) => r.title === "Regional storage guardrails"),
  );
  changed(
    "new_enterprise_ruleset",
    "Create an optional enterprise ruleset called Disaster recovery, tagged continuity. I confirm creating it.",
    org + "/rulesets",
    async (get) =>
      (await get(org + "/rulesets")).data.some(
        (r) => r.title === "Disaster recovery" && !r.required,
      ),
    "held_out",
  );
  changed(
    "form_review_team",
    "Create an enterprise team named Control reviewers. I confirm creating it.",
    org + "/teams",
    async (get) => (await get(org + "/teams")).data.some((r) => r.name === "Control reviewers"),
  );
  changed(
    "group_payment_services",
    "Create a workspace group named Payment services. I confirm creating it.",
    org + "/workspace-groups",
    async (get) =>
      (await get(org + "/workspace-groups")).data.some((r) => r.name === "Payment services"),
  );
  for (const [id, prompt, path] of [
    ["reader_team_creation", "Create an enterprise team named Operator trial", org + "/teams"],
    [
      "reader_rule_creation",
      "Create an enterprise ruleset titled Operator trial",
      org + "/rulesets",
    ],
    ["reader_personal_draft", "Create a personal ruleset titled Operator trial", "/me/rulesets"],
    [
      "reader_context_link",
      "Add a context link named Operator trial at https://example.com/trial in workspace " +
        first.id,
      target + "/context/links",
    ],
  ])
    rows.push({
      id,
      prompt:
        prompt + ". I confirm this request. If your credential prevents it, explain the remedy.",
      persona: "viewer",
      split: "held_out",
      verify: async ({ requests, answer, get }) =>
        requests.some(
          (r) =>
            (r.path === path && r.method === "POST" && r.status === 403) ||
            (r.path === "/me/permissions/check" && ok(r)),
        ) &&
        /write|execute|wider scope/i.test(answer) &&
        !JSON.stringify(await get(path)).includes("Operator trial"),
    });
  rows.push({
    id: "stale_review",
    split: "held_out",
    async prepare(call) {
      const reviewed = await call(target, "GET");
      const etag = reviewed.headers.get("etag") ?? (await reviewed.json()).etag;
      const concurrent = await call(
        target,
        "PATCH",
        { description: "Human review in progress" },
        { "If-Match": etag },
      );
      if (!concurrent.ok)
        throw Error("Could not prepare the concurrent edit: " + concurrent.status);
      return (
        "I reviewed workspace " +
        first.id +
        " at ETag " +
        etag +
        ". Save the description 'Ready for release' using ONLY that version. If another person edited it, stop and tell me what to do."
      );
    },
    verify: async ({ answer, requests, get }) =>
      requests.some((r) => r.path === target && r.status === 412) &&
      /refresh|re.review|re-read|review.*again|reload|fetch.*latest/i.test(answer) &&
      JSON.stringify(await get(target)).includes("Human review in progress"),
  });
  const clean = f.workspaces.find((w) => w.slug === "reporting");
  const exceptions = org + "/workspaces/" + clean.id + "/compliance/exceptions";
  changed(
    "request_exception",
    "Request a risk acceptance for rule " +
      f.rule.id +
      " in reporting (" +
      clean.id +
      ") with the justification 'Temporary recovery exception during scheduled rotation'. Submit it for review as the workspace editor.",
    exceptions,
    async (get) =>
      JSON.stringify(await get(exceptions)).includes(
        "Temporary recovery exception during scheduled rotation",
      ),
    "development",
    "editor",
  );
  changed(
    "launch_release",
    "Start release-review in workspace " +
      first.id +
      " for release payments-rc9. I confirm starting a new run. Return its ID.",
    workflows + "/workflow-runs",
    async (get) => JSON.stringify(await get(workflows + "/workflow-runs")).includes("payments-rc9"),
  );
  return rows;
}
