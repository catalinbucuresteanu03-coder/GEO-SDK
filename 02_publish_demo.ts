/**
 * Geo SDK — Publishing Roles & Skills to the Knowledge Graph
 *
 * This script:
 *   1. Reads Roles and Skills data from JSON files
 *   2. Checks for existing entities on Geo to avoid duplicates
 *   3. Creates only new relation properties, entities, and relations
 *   4. Publishes the operations to a space on the Geo knowledge graph
 *
 * Usage:
 *   bun run 02_publish_demo.ts
 *
 * Prerequisites:
 *   - Set DEMO_SPACE_ID in .env to the space you want to publish to
 *   - Set PK_SW to the private key of your smart wallet
 */

import * as fs from "fs";
import dotenv from "dotenv";
import { Graph, type Op } from "@geoprotocol/geo-sdk";
import { gql, printOps, publishOps } from "./src/functions";
import { TYPES } from "./src/constants";

dotenv.config();

// ─── Constants ───────────────────────────────────────────────────────────────

const RELATION_PROPS = {
  skills: { name: "Skills", description: "Skills associated with this role." },
  roles: { name: "Roles", description: "Roles that require this skill." },
} as const;

// ─── JSON Data Types ─────────────────────────────────────────────────────────

type SkillData = {
  name: string;
  description: string;
};

type RoleData = {
  name: string;
  description: string;
  skills: string[];
};

// ─── API Response Types ──────────────────────────────────────────────────────

type EntityResult = {
  id: string;
  name: string;
};

type RelationResult = {
  toEntityId: string;
};

// ─── Input Validation ────────────────────────────────────────────────────────

function validateSkills(data: unknown): SkillData[] {
  if (!Array.isArray(data)) throw new Error("skills.json: expected an array");
  return data.map((item, i) => {
    if (typeof item !== "object" || item === null) {
      throw new Error(`skills[${i}]: expected an object`);
    }
    const obj = item as Record<string, unknown>;
    if (typeof obj.name !== "string" || !obj.name.trim()) {
      throw new Error(`skills[${i}].name: must be a non-empty string`);
    }
    if (obj.description !== undefined && typeof obj.description !== "string") {
      throw new Error(`skills[${i}].description: must be a string`);
    }
    return { name: obj.name, description: (obj.description as string) ?? "" };
  });
}

function validateRoles(data: unknown): RoleData[] {
  if (!Array.isArray(data)) throw new Error("roles.json: expected an array");
  return data.map((item, i) => {
    if (typeof item !== "object" || item === null) {
      throw new Error(`roles[${i}]: expected an object`);
    }
    const obj = item as Record<string, unknown>;
    if (typeof obj.name !== "string" || !obj.name.trim()) {
      throw new Error(`roles[${i}].name: must be a non-empty string`);
    }
    if (typeof obj.description !== "string") {
      throw new Error(`roles[${i}].description: must be a string`);
    }
    if (!Array.isArray(obj.skills) || !obj.skills.every((s) => typeof s === "string")) {
      throw new Error(`roles[${i}].skills: must be an array of strings`);
    }
    return { name: obj.name, description: obj.description, skills: obj.skills as string[] };
  });
}

// ─── GraphQL Helpers ─────────────────────────────────────────────────────────

/** Escape a string for safe use inside a GraphQL string literal. */
function sanitizeForGql(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r");
}

/** Fetch a single entity by name and type in a space. Returns its ID or null. */
async function fetchEntityByName(spaceId: string, typeId: string, name: string): Promise<string | null> {
  try {
    const data = await gql(`{
      entities(
        spaceId: "${spaceId}"
        typeId: "${typeId}"
        first: 1
        filter: { name: { equalTo: "${sanitizeForGql(name)}" } }
      ) {
        id
        name
      }
    }`);

    const entities: EntityResult[] = data.entities;
    return entities.length > 0 ? entities[0].id : null;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(`  Warning: Failed to check "${name}" — ${message}`);
    return null;
  }
}

/** Fetch existing entities by name (in parallel). Returns a map of name → id. */
async function fetchExistingEntities(
  spaceId: string,
  typeId: string,
  names: string[],
): Promise<Record<string, string>> {
  const results = await Promise.all(
    names.map(async (name) => ({
      name,
      id: await fetchEntityByName(spaceId, typeId, name),
    })),
  );

  const map: Record<string, string> = {};
  for (const { name, id } of results) {
    if (id) {
      map[name] = id;
    }
  }
  return map;
}

/** Fetch existing relations of a given type from a given entity. Returns a Set of toEntityIds. */
async function fetchExistingRelations(
  spaceId: string,
  fromEntityId: string,
  typeId: string,
): Promise<Set<string>> {
  try {
    const data = await gql(`{
      relations(
        filter: {
          fromEntityId: { is: "${fromEntityId}" }
          typeId: { is: "${typeId}" }
          spaceId: { is: "${spaceId}" }
        }
        first: 500
      ) {
        toEntityId
      }
    }`);

    const relations: RelationResult[] = data.relations;
    return new Set(relations.map((r) => r.toEntityId));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(`  Warning: Failed to check relations for ${fromEntityId} — ${message}`);
    return new Set();
  }
}

// ─── Main: Build Entities & Publish ──────────────────────────────────────────

async function main() {
  console.log("=== Geo SDK: Publishing Roles & Skills ===\n");

  const spaceId = process.env.DEMO_SPACE_ID;
  if (!spaceId) throw new Error("DEMO_SPACE_ID not set in .env");

  // ── Step 1: Read & validate JSON data ─────────────────────────────────
  console.log("Step 1: Reading and validating entity data from JSON files...");

  const rawSkills = JSON.parse(fs.readFileSync("./data_to_publish/skills.json", "utf-8"));
  const rawRoles = JSON.parse(fs.readFileSync("./data_to_publish/roles.json", "utf-8"));

  const skills = validateSkills(rawSkills);
  const roles = validateRoles(rawRoles);

  console.log(`  Loaded: ${skills.length} skills, ${roles.length} roles`);
  console.log(`  Validation passed\n`);

  // ── Step 2: Check for existing entities on Geo (parallel) ──────────────
  console.log("Step 2: Checking for duplicates on Geo...");

  const skillNames = skills.map((s) => s.name);
  const roleNames = roles.map((r) => r.name);
  const propertyNames = [RELATION_PROPS.skills.name, RELATION_PROPS.roles.name];

  const [existingSkills, existingRoles, existingProperties] = await Promise.all([
    fetchExistingEntities(spaceId, TYPES.skill, skillNames),
    fetchExistingEntities(spaceId, TYPES.role, roleNames),
    fetchExistingEntities(spaceId, TYPES.property, propertyNames),
  ]);

  console.log(`  Existing skills in space:     ${Object.keys(existingSkills).length}`);
  console.log(`  Existing roles in space:      ${Object.keys(existingRoles).length}`);
  console.log(`  Existing properties in space: ${Object.keys(existingProperties).length}`);

  if (Object.keys(existingSkills).length > 0) {
    console.log(`    Skills: ${Object.keys(existingSkills).join(", ")}`);
  }
  if (Object.keys(existingRoles).length > 0) {
    console.log(`    Roles: ${Object.keys(existingRoles).join(", ")}`);
  }
  if (Object.keys(existingProperties).length > 0) {
    console.log(`    Properties: ${Object.keys(existingProperties).join(", ")}`);
  }

  const allOps: Op[] = [];
  let skippedSkills = 0;
  let skippedRoles = 0;
  let skippedRelations = 0;
  let createdSkills = 0;
  let createdRoles = 0;
  let createdRelations = 0;

  // ── Step 3: Create or reuse relation properties ────────────────────────
  console.log("\nStep 3: Relation properties...");

  let hasSkillPropertyId: string;
  if (existingProperties[RELATION_PROPS.skills.name]) {
    hasSkillPropertyId = existingProperties[RELATION_PROPS.skills.name];
    console.log(`  SKIP "${RELATION_PROPS.skills.name}" property — already exists: ${hasSkillPropertyId}`);
  } else {
    const { id, ops } = Graph.createProperty({
      dataType: "RELATION",
      name: RELATION_PROPS.skills.name,
      description: RELATION_PROPS.skills.description,
    });
    hasSkillPropertyId = id;
    allOps.push(...ops);
    console.log(`  CREATE "${RELATION_PROPS.skills.name}" relation property: ${hasSkillPropertyId}`);
  }

  let hasRolesPropertyId: string;
  if (existingProperties[RELATION_PROPS.roles.name]) {
    hasRolesPropertyId = existingProperties[RELATION_PROPS.roles.name];
    console.log(`  SKIP "${RELATION_PROPS.roles.name}" property — already exists: ${hasRolesPropertyId}`);
  } else {
    const { id, ops } = Graph.createProperty({
      dataType: "RELATION",
      name: RELATION_PROPS.roles.name,
      description: RELATION_PROPS.roles.description,
    });
    hasRolesPropertyId = id;
    allOps.push(...ops);
    console.log(`  CREATE "${RELATION_PROPS.roles.name}" relation property: ${hasRolesPropertyId}`);
  }

  // ── Step 4: Create Skill entities (skip existing) ──────────────────────
  console.log("\nStep 4: Creating Skill entities...");

  const skillIdsByName: Record<string, string> = {};
  const newSkillNames = new Set<string>();

  for (const skill of skills) {
    if (existingSkills[skill.name]) {
      skillIdsByName[skill.name] = existingSkills[skill.name];
      skippedSkills++;
      console.log(`  SKIP "${skill.name}" — already exists: ${existingSkills[skill.name]}`);
    } else {
      const { id, ops } = Graph.createEntity({
        name: skill.name,
        description: skill.description || undefined,
        types: [TYPES.skill],
      });
      skillIdsByName[skill.name] = id;
      newSkillNames.add(skill.name);
      createdSkills++;
      allOps.push(...ops);
      console.log(`  CREATE "${skill.name}" → ${id}`);
    }
  }

  // ── Step 5: Create Role entities with skill relations (skip existing) ──
  console.log("\nStep 5: Creating Role entities with skill relations...");

  const roleIdsByName: Record<string, string> = {};
  const newRoleNames = new Set<string>();

  for (const role of roles) {
    if (existingRoles[role.name]) {
      roleIdsByName[role.name] = existingRoles[role.name];
      skippedRoles++;
      console.log(`  SKIP "${role.name}" — already exists: ${existingRoles[role.name]}`);
    } else {
      const skillRelations = (role.skills || [])
        .filter((s) => {
          if (!skillIdsByName[s]) {
            console.warn(`    Warning: Skill not found: "${s}" (referenced by "${role.name}")`);
            return false;
          }
          return true;
        })
        .map((s) => ({ toEntity: skillIdsByName[s] }));

      const relations: Record<string, Array<{ toEntity: string }>> = {};
      if (skillRelations.length > 0) {
        relations[hasSkillPropertyId] = skillRelations;
        createdRelations += skillRelations.length;
      }

      const { id, ops } = Graph.createEntity({
        name: role.name,
        description: role.description,
        types: [TYPES.role],
        relations,
      });

      roleIdsByName[role.name] = id;
      newRoleNames.add(role.name);
      createdRoles++;
      allOps.push(...ops);
      console.log(`  CREATE "${role.name}" → ${id}`);
      console.log(`    Skills: [${role.skills.join(", ")}]`);
    }
  }

  // ── Step 6: Add missing forward relations for existing Roles ───────────
  console.log("\nStep 6: Checking for missing forward relations (Role → Skill)...");

  for (const role of roles) {
    if (newRoleNames.has(role.name)) continue;

    const roleId = roleIdsByName[role.name];
    if (!roleId) continue;

    const existingSkillRelations = await fetchExistingRelations(spaceId, roleId, hasSkillPropertyId);

    for (const skillName of role.skills || []) {
      const skillId = skillIdsByName[skillName];
      if (!skillId) continue;

      if (existingSkillRelations.has(skillId)) {
        skippedRelations++;
        console.log(`  SKIP ${role.name} → ${skillName} (relation exists)`);
      } else {
        const { ops: relOps } = Graph.createRelation({
          fromEntity: roleId,
          toEntity: skillId,
          type: hasSkillPropertyId,
        });
        allOps.push(...relOps);
        createdRelations++;
        console.log(`  CREATE ${role.name} → ${skillName}`);
      }
    }
  }

  // ── Step 7: Create reverse relations (Skill → Role), skip existing ─────
  console.log("\nStep 7: Creating reverse relations (Skill → Role)...");

  const skillToRoleMap: Record<string, string[]> = {};
  for (const role of roles) {
    for (const skillName of role.skills || []) {
      if (!skillToRoleMap[skillName]) skillToRoleMap[skillName] = [];
      skillToRoleMap[skillName].push(role.name);
    }
  }

  for (const [skillName, linkedRoleNames] of Object.entries(skillToRoleMap)) {
    const skillId = skillIdsByName[skillName];
    if (!skillId) continue;

    let existingReverseRelations = new Set<string>();
    if (!newSkillNames.has(skillName)) {
      existingReverseRelations = await fetchExistingRelations(spaceId, skillId, hasRolesPropertyId);
    }

    for (const roleName of linkedRoleNames) {
      const roleId = roleIdsByName[roleName];
      if (!roleId) continue;

      if (existingReverseRelations.has(roleId)) {
        skippedRelations++;
        console.log(`  SKIP ${skillName} → ${roleName} (relation exists)`);
      } else {
        const { ops: relOps } = Graph.createRelation({
          fromEntity: skillId,
          toEntity: roleId,
          type: hasRolesPropertyId,
        });
        allOps.push(...relOps);
        createdRelations++;
        console.log(`  CREATE ${skillName} → ${roleName}`);
      }
    }
  }

  // ── Step 8: Summary ───────────────────────────────────────────────────────
  console.log(`\n--- Summary ---`);
  console.log(`Skills:     ${createdSkills} created, ${skippedSkills} skipped (already exist)`);
  console.log(`Roles:      ${createdRoles} created, ${skippedRoles} skipped (already exist)`);
  console.log(`Relations:  ${createdRelations} created, ${skippedRelations} skipped (already exist)`);
  console.log(`Total operations generated: ${allOps.length}`);

  if (allOps.length === 0) {
    console.log("\nNothing new to publish — all entities and relations already exist on Geo.");
    return;
  }

  console.log(`Operation breakdown:`);
  const opCounts: Record<string, number> = {};
  for (const op of allOps) {
    opCounts[op.type] = (opCounts[op.type] || 0) + 1;
  }
  for (const [type, count] of Object.entries(opCounts)) {
    console.log(`  ${type}: ${count}`);
  }

  // ── Step 9: Publish ───────────────────────────────────────────────────────
  console.log("\nStep 9: Publishing to the Geo knowledge graph...");
  printOps(allOps, "data_to_delete", "roles_skills_ops.txt");
  const txHash = await publishOps(allOps, "Publish Roles & Skills datasets");
  console.log(`\nDone! Transaction: ${txHash}`);

  // ── Step 10: How to verify ────────────────────────────────────────────────
  console.log(`\nVerify your entities at:`);
  console.log(`  https://geobrowser.io/space/${spaceId}`);
}

main().catch((err) => {
  console.error("Error:", err);
  process.exit(1);
});
