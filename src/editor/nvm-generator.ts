const NVM_VALIDATION_SOURCE = String.raw`static modbus_uint8_t nvm_entry_is_valid(const reg_table_entry_t *entry)
{
    modbus_uint8_t valid = 0U;

    if ((entry->nvm_offset != NVM_OFFSET_UNUSED) &&
        (entry->type != REG_TYPE_RESERVED) &&
        (entry->size != 0U) &&
        (entry->nvm_offset < (uint16_t)NVM_TOTAL_SIZE) &&
        (entry->size <= (uint16_t)((uint16_t)NVM_TOTAL_SIZE - entry->nvm_offset))) {
        valid = 1U;
    }
    return valid;
}

static modbus_uint8_t validate_u16_data(const reg_table_entry_t *entry,
                                                    const modbus_uint8_t *data)
{
    modbus_uint8_t valid = 0U;

    if ((entry->length != 0U) &&
        (entry->size == (uint16_t)(entry->length * (uint16_t)sizeof(uint16_t)))) {
        uint16_t i = 0U;
@if_uint16@        const uint16_t min_value = @min_uint16@;@end@
        const uint16_t max_value = @max_uint16@;

        valid = 1U;
        while ((valid != 0U) && (i < entry->length)) {
            uint16_t value;

            (void)memmove((modbus_uint8_t *)&value, &data[(uint16_t)(i * (uint16_t)sizeof(uint16_t))], sizeof(value));
            if (@if_uint16@(value < min_value) || @end@(value > max_value)) {
                valid = 0U;
            }
            ++i;
        }
    }
    return valid;
}

static modbus_uint8_t validate_u32_data(const reg_table_entry_t *entry,
                                                    const modbus_uint8_t *data)
{
    modbus_uint8_t valid = 0U;

    if ((entry->length != 0U) &&
        (entry->size == (uint16_t)(entry->length * (uint16_t)sizeof(uint32_t)))) {
        uint16_t i = 0U;
@if_uint32@        const uint32_t min_value = @min_uint32@;@end@
        const uint32_t max_value = @max_uint32@;

        valid = 1U;
        while ((valid != 0U) && (i < entry->length)) {
            uint32_t value;

            (void)memmove((modbus_uint8_t *)&value, &data[(uint16_t)(i * (uint16_t)sizeof(uint32_t))], sizeof(value));
            if (@if_uint32@(value < min_value) || @end@(value > max_value)) {
                valid = 0U;
            }
            ++i;
        }
    }
    return valid;
}

static modbus_uint8_t validate_float_data(const reg_table_entry_t *entry,
                                                      const modbus_uint8_t *data)
{
    modbus_uint8_t valid = 0U;

    if ((entry->length != 0U) &&
        (entry->size == (uint16_t)(entry->length * (uint16_t)sizeof(modbus_float32_t)))) {
        uint16_t i = 0U;
        const modbus_float32_t min_value = @min_float@;
        const modbus_float32_t max_value = @max_float@;

        valid = 1U;
        while ((valid != 0U) && (i < entry->length)) {
            modbus_float32_t value;

            (void)memmove((modbus_uint8_t *)&value, &data[(uint16_t)(i * (uint16_t)sizeof(modbus_float32_t))], sizeof(value));
            if (!((value >= min_value) && (value <= max_value))) {
                valid = 0U;
            }
            ++i;
        }
    }
    return valid;
}

static modbus_uint8_t validate_string_data(const reg_table_entry_t *entry,
                                                       const modbus_uint8_t *data)
{
    modbus_uint8_t valid = 0U;

    if ((entry->size != 0U) && (entry->length == entry->size)) {
        valid = (modbus_string_field_is_valid((const char *)data, entry->size) != 0) ? 1U : 0U;
    }
    return valid;
}

static modbus_uint8_t nvm_data_is_valid(const reg_table_entry_t *entry,
                                                    const modbus_uint8_t *data)
{
    modbus_uint8_t valid = 0U;

    if ((entry != (void *)0) && (data != (void *)0)) {
        switch (entry->type) {
        case REG_TYPE_UINT16:
        case REG_TYPE_UINT16_ARRAY:
            valid = validate_u16_data(entry, data);
            break;

        case REG_TYPE_UINT32:
        case REG_TYPE_UINT32_ARRAY:
            valid = validate_u32_data(entry, data);
            break;

        case REG_TYPE_FLOAT:
        case REG_TYPE_FLOAT_ARRAY:
            valid = validate_float_data(entry, data);
            break;

        case REG_TYPE_STRING:
            valid = validate_string_data(entry, data);
            break;

        case REG_TYPE_RESERVED:
            /* @no_action Reserved entries have no stored value. */
            break;
        default:
            /* @no_action Keep unsupported types invalid. */
            break;
        }
    }
    return valid;
}
`;

// Storage-specific pieces are selected together. Reset is available in all profiles.
function persistence(enabled: boolean, enumValidation: string) {
  if (!enabled) return {
    map: "", offset: "", scalar: "", array: "", string: "", changed: "", compare: "", commit: "", types: "", api: "", dirty: "", state: "", storage: "", transfer: "",
    helper: "", offsets: (_offset: string): string[] => []
  };
  return {
    helper: ACCESS_NVM_HELPER,
    offsets: (offset: string) => [offset],
    map: `/* NVM size and unused offset */
#define NVM_TOTAL_SIZE     (@NVM_SIZE@U)
#define NVM_OFFSET_UNUSED  (NVM_TOTAL_SIZE)

/* Maximum byte size of one NVM-backed register entry. */
#define NVM_MAX_ENTRY_SIZE_BYTES (@NVM_MAX_ENTRY_SIZE_BYTES@U)`,
    offset: `    uint16_t     nvm_offset;`,
    scalar: `            write_nvm_if_used(entry->nvm_offset);`,
    array: `            if (g_reg_table_slave[MODBUS_IDX_@NAME@].nvm_offset != NVM_OFFSET_UNUSED)
            {
                const uint16_t nvm_offset = (uint16_t)(g_reg_table_slave[MODBUS_IDX_@NAME@].nvm_offset +
                                                        (uint16_t)(index * sizeof(@BASE@)));
                write_nvm_if_used(nvm_offset);
            }`,
    string: `            write_nvm_if_used(g_reg_table_slave[MODBUS_IDX_@NAME@].nvm_offset);`,
    changed: `    modbus_uint8_t nvm_changed = 0U;`,
    compare: `            if (entry->nvm_offset != NVM_OFFSET_UNUSED)
            {
                nvm_changed = 1U;
            }`,
    commit: `    if (nvm_changed != 0U)
    {
        modbus_reg_nvm_mark_dirty();
    }`,
    types: `typedef enum {
    MODBUS_NVM_CAPTURE_UNCHANGED = 0,
    MODBUS_NVM_CAPTURE_CAPTURED,
    MODBUS_NVM_CAPTURE_INVALID_ARG,
    MODBUS_NVM_CAPTURE_BUFFER_TOO_SMALL,
    MODBUS_NVM_CAPTURE_STORAGE_ERROR
} modbus_nvm_capture_result_t;

typedef enum {
    MODBUS_NVM_RESTORE_OK = 0,
    MODBUS_NVM_RESTORE_REPAIRED,
    MODBUS_NVM_RESTORE_INVALID_ARG,
    MODBUS_NVM_RESTORE_SIZE_MISMATCH,
    MODBUS_NVM_RESTORE_STORAGE_ERROR
} modbus_nvm_restore_result_t;
`,
    api: `void modbus_reg_nvm_mark_dirty(void);
/* Synchronous copy into caller-owned storage; consumes dirty only on success. */
modbus_nvm_capture_result_t modbus_reg_nvm_capture_if_changed(
    modbus_uint8_t *dst, uint16_t capacity);
/* Exact-size image; invalid entries use their defaults and request saving. */
modbus_nvm_restore_result_t modbus_reg_nvm_restore(
    const modbus_uint8_t *src, uint16_t size);
`,
    dirty: `        modbus_reg_nvm_mark_dirty();`,
    state: `static modbus_uint8_t s_nvm_dirty = 0U;

${NVM_VALIDATION_SOURCE}`,
    storage: `/* The generated map and RAM locations are immutable during a transfer.
 * Check the entire image before touching destination bytes or consuming dirty. */
static modbus_uint8_t nvm_storage_is_ready(void)
{
    uint16_t i = 0U;
    modbus_uint8_t ready = 1U;
    const reg_table_entry_t *entry;

    while ((i < MODBUS_REG_TABLE_COUNT) && (ready != 0U)) {
        entry = &g_reg_table_slave[i];
        if (nvm_entry_is_valid(entry) != 0U) {
            if (modbus_reg_bytes(entry) == (void *)0) {
                ready = 0U;
            }
        }
        ++i;
    }
    return ready;
}

void modbus_reg_nvm_mark_dirty(void)
{
    s_nvm_dirty = 1U;
}
`,
    transfer: `modbus_nvm_capture_result_t modbus_reg_nvm_capture_if_changed(
    modbus_uint8_t *dst, uint16_t capacity)
{
    modbus_nvm_capture_result_t result;

    if (dst == (void *)0) {
        result = MODBUS_NVM_CAPTURE_INVALID_ARG;
    } else if (capacity < (uint16_t)NVM_TOTAL_SIZE) {
        result = MODBUS_NVM_CAPTURE_BUFFER_TOO_SMALL;
    } else if (s_nvm_dirty == 0U) {
        result = MODBUS_NVM_CAPTURE_UNCHANGED;
    } else if (nvm_storage_is_ready() == 0U) {
        result = MODBUS_NVM_CAPTURE_STORAGE_ERROR;
    } else {
        uint16_t i;
        const reg_table_entry_t *entry;

        (void)memset(dst, 0xFF, (uint16_t)NVM_TOTAL_SIZE);
        for (i = 0U; i < MODBUS_REG_TABLE_COUNT; ++i) {
            entry = &g_reg_table_slave[i];
            if (nvm_entry_is_valid(entry) != 0U) {
                (void)memmove(&dst[entry->nvm_offset], modbus_reg_bytes(entry), entry->size);
            }
        }
        s_nvm_dirty = 0U;
        result = MODBUS_NVM_CAPTURE_CAPTURED;
    }
    return result;
}

static modbus_uint8_t nvm_restore_entry(uint16_t i, const modbus_uint8_t *src)
{
    modbus_uint8_t repaired = 0U;
    const reg_table_entry_t *entry;

    entry = &g_reg_table_slave[i];
    if (nvm_entry_is_valid(entry) != 0U) {
        modbus_uint8_t valid;
        const modbus_uint8_t *data;

        data = &src[entry->nvm_offset];
        valid = nvm_data_is_valid(entry, data);${enumValidation}
        if (valid != 0U) {
            (void)memmove(modbus_reg_bytes(entry), data, entry->size);
        } else {
            reset_entry(entry);
            repaired = 1U;
        }
    }
    return repaired;
}

modbus_nvm_restore_result_t modbus_reg_nvm_restore(
    const modbus_uint8_t *src, uint16_t size)
{
    modbus_nvm_restore_result_t result;

    if (src == (void *)0) {
        result = MODBUS_NVM_RESTORE_INVALID_ARG;
    } else if (size != (uint16_t)NVM_TOTAL_SIZE) {
        result = MODBUS_NVM_RESTORE_SIZE_MISMATCH;
    } else if (nvm_storage_is_ready() == 0U) {
        result = MODBUS_NVM_RESTORE_STORAGE_ERROR;
    } else {
        uint16_t i;
        modbus_uint8_t repaired = 0U;

        for (i = 0U; i < MODBUS_REG_TABLE_COUNT; ++i) {
            if (nvm_restore_entry(i, src) != 0U) {
                repaired = 1U;
            }
        }
        s_nvm_dirty = repaired;
        result = (repaired != 0U) ? MODBUS_NVM_RESTORE_REPAIRED : MODBUS_NVM_RESTORE_OK;
    }
    return result;
}`,
  };
}
type Persistence = ReturnType<typeof persistence>;

function bindPersistence(template: string, parts: Persistence) {
  return template.replace(/@persist_(\w+)@/g, (_, key: keyof Persistence) => {
    const value = parts[key];
    if (typeof value !== "string") throw Error("Unknown persistence field " + key);
    return value;
  });
}

function generateNvm(project: RegmapDocument, entries: readonly GeneratorEntry[], reset: string, nv: Persistence, enums: EnumSupport): GeneratedFiles {
  const groups = project.resetGroupDefs ?? [];
  const header = `#ifndef MODBUS_REG_NVM_SLAVE_H
#define MODBUS_REG_NVM_SLAVE_H

#include "modbus_reg_map_slave.h"

typedef enum {
${groups.map(group => "    MODBUS_RESET_GROUP_" + group.id.toUpperCase() + ",").join("\n")}
    MODBUS_RESET_GROUP_COUNT
} modbus_reset_group_t;

typedef enum {
    MODBUS_RESET_OK = 0,
    MODBUS_RESET_INVALID_GROUP
} modbus_reset_result_t;

${nv.types}
/* Call these APIs in one execution context, outside compound RAM updates. */
/* Boot preparation; does not request saving. */
void modbus_reg_load_defaults(void);
/* Reset the selected group in RAM and request saving when persistence is enabled. */
modbus_reset_result_t modbus_reg_reset_defaults(modbus_reset_group_t group);
${nv.api}
#endif /* MODBUS_REG_NVM_SLAVE_H */
`;
  requireEnumPolicy(header, "modbus_reset_group_t",
    [...groups.map(group => "MODBUS_RESET_GROUP_" + group.id.toUpperCase()), "MODBUS_RESET_GROUP_COUNT"]);
  const members = groups.map(group => entries.filter(entry => entry.resetGroups.includes(group.id)));
  const declarations = members.map((items, i) => items.length ?
    `    static const uint16_t s_reset_group_${i}[] = {\n${items.map(entry => "        " + indexMacro(entry) + ",").join("\n")}\n    };\n` : "").join("\n");
  const cases = groups.map((group, i) => `    case MODBUS_RESET_GROUP_${group.id.toUpperCase()}:
        indices = ${members[i].length ? "s_reset_group_" + i : "(void *)0"};
        count = ${members[i].length}U;
        break;`).join("\n");
  const source = `#include "modbus_reg_nvm_slave.h"
#include "modbus_reg_map_slave_internal.h"
#include "modbus_reg_idx_slave.h"
${enums.internal}#include <string.h>

${nv.state}
static void reset_entry(const reg_table_entry_t *entry)
{
${reset}
}

${nv.storage}
void modbus_reg_load_defaults(void)
{
    uint16_t i;

    for (i = 0U; i < MODBUS_REG_TABLE_COUNT; ++i) {
        reset_entry(&g_reg_table_slave[i]);
    }
}

modbus_reset_result_t modbus_reg_reset_defaults(modbus_reset_group_t group)
{
${groups.length ? `${declarations}    const uint16_t *indices;
    uint16_t count;
    modbus_reset_result_t result = MODBUS_RESET_OK;

    switch (group) {
${cases}
    case MODBUS_RESET_GROUP_COUNT:
        result = MODBUS_RESET_INVALID_GROUP;
        break;
    default:
        result = MODBUS_RESET_INVALID_GROUP;
        break;
    }
    if (result == MODBUS_RESET_OK) {
        uint16_t i;

        for (i = 0U; i < count; ++i) {
            const reg_table_entry_t *entry = &g_reg_table_slave[indices[i]];
            reset_entry(entry);
        }
${nv.dirty}
    }
    return result;` : `    /*
     * Keep the reset interface when no groups are configured.
     * @design MISRA-C:2012 2.7
     * @design MISRA-C:2012 8.7
     */
    (void)group;
    return MODBUS_RESET_INVALID_GROUP;`}
}

${nv.transfer}
`;
  return {"modbus_reg_nvm_slave.h": header, "modbus_reg_nvm_slave.c": source};
}
