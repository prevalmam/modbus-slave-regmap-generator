const NVM_VALIDATION_SOURCE = String.raw`static modbus_bool_t nvm_entry_is_valid(const register_table_entry_t * const p_entry)
{
    modbus_bool_t b_is_valid = MODBUS_FALSE;

    /* cast: The checked offset leaves at most 65535 bytes. */
    if ((p_entry->nvm_offset != NVM_OFFSET_UNUSED) &&
        (p_entry->type != REGISTER_TYPE_RESERVED) &&
        (p_entry->size != 0U) &&
        (p_entry->nvm_offset < (uint16_t)NVM_TOTAL_SIZE) &&
        (p_entry->size <= (uint16_t)((uint16_t)NVM_TOTAL_SIZE - p_entry->nvm_offset)))
    {
        b_is_valid = MODBUS_TRUE;
    }
    return b_is_valid;
}

static modbus_bool_t validate_uint16_data(const register_table_entry_t * const p_entry,
                                                    const modbus_uint8_t * const p_data)
{
    modbus_bool_t b_is_valid = MODBUS_FALSE;

    /* cast: Generated entries fit a 16-bit byte count. */
    if ((p_entry->length != 0U) &&
        (p_entry->size == (uint16_t)(p_entry->length * (uint16_t)sizeof(uint16_t))))
    {
        uint16_t element_index = 0U;
@if_uint16@        const uint16_t minimum_value = @min_uint16@;@end@
        const uint16_t maximum_value = @max_uint16@;

        b_is_valid = MODBUS_TRUE;
        while ((b_is_valid != MODBUS_FALSE) && (element_index < p_entry->length))
        {
            uint16_t value;

            /* cast: A byte pointer can access the entire object. */
            /* cast: Element offsets stay within the 16-bit entry size. */
            (void)memmove((modbus_uint8_t *)&value, &p_data[(uint16_t)(element_index * (uint16_t)sizeof(uint16_t))], sizeof(value));
            if (@if_uint16@(value < minimum_value) || @end@(value > maximum_value))
            {
                b_is_valid = MODBUS_FALSE;
            }
            ++element_index;
        }
    }
    return b_is_valid;
}

static modbus_bool_t validate_uint32_data(const register_table_entry_t * const p_entry,
                                                    const modbus_uint8_t * const p_data)
{
    modbus_bool_t b_is_valid = MODBUS_FALSE;

    /* cast: Generated entries fit a 16-bit byte count. */
    if ((p_entry->length != 0U) &&
        (p_entry->size == (uint16_t)(p_entry->length * (uint16_t)sizeof(uint32_t))))
    {
        uint16_t element_index = 0U;
@if_uint32@        const uint32_t minimum_value = @min_uint32@;@end@
        const uint32_t maximum_value = @max_uint32@;

        b_is_valid = MODBUS_TRUE;
        while ((b_is_valid != MODBUS_FALSE) && (element_index < p_entry->length))
        {
            uint32_t value;

            /* cast: A byte pointer can access the entire object. */
            /* cast: Element offsets stay within the 16-bit entry size. */
            (void)memmove((modbus_uint8_t *)&value, &p_data[(uint16_t)(element_index * (uint16_t)sizeof(uint32_t))], sizeof(value));
            if (@if_uint32@(value < minimum_value) || @end@(value > maximum_value))
            {
                b_is_valid = MODBUS_FALSE;
            }
            ++element_index;
        }
    }
    return b_is_valid;
}

static modbus_bool_t validate_float_data(const register_table_entry_t * const p_entry,
                                                      const modbus_uint8_t * const p_data)
{
    modbus_bool_t b_is_valid = MODBUS_FALSE;

    /* cast: Generated entries fit a 16-bit byte count. */
    if ((p_entry->length != 0U) &&
        (p_entry->size == (uint16_t)(p_entry->length * (uint16_t)sizeof(modbus_float32_t))))
    {
        uint16_t element_index = 0U;
        const modbus_float32_t minimum_value = @min_float@;
        const modbus_float32_t maximum_value = @max_float@;

        b_is_valid = MODBUS_TRUE;
        while ((b_is_valid != MODBUS_FALSE) && (element_index < p_entry->length))
        {
            modbus_float32_t value;

            /* cast: A byte pointer can access the entire object. */
            /* cast: Element offsets stay within the 16-bit entry size. */
            (void)memmove((modbus_uint8_t *)&value, &p_data[(uint16_t)(element_index * (uint16_t)sizeof(modbus_float32_t))], sizeof(value));
            if (!((value >= minimum_value) && (value <= maximum_value)))
            {
                b_is_valid = MODBUS_FALSE;
            }
            ++element_index;
        }
    }
    return b_is_valid;
}

static modbus_bool_t validate_string_data(const register_table_entry_t * const p_entry,
                                                       const modbus_uint8_t * const p_data)
{
    modbus_bool_t b_is_valid = MODBUS_FALSE;

    if ((p_entry->size != 0U) && (p_entry->length == p_entry->size))
    {
        /* cast: Bounded character reads preserve the stored byte layout. */
        b_is_valid = modbus_string_field_is_valid((const char *)p_data, p_entry->size);
    }
    return b_is_valid;
}

static modbus_bool_t nvm_data_is_valid(const register_table_entry_t * const p_entry,
                                                    const modbus_uint8_t * const p_data)
{
    modbus_bool_t b_is_valid = MODBUS_FALSE;

    if ((p_entry != (void *)0) && (p_data != (void *)0))
    {
        switch (p_entry->type)
        {
            case REGISTER_TYPE_UINT16:
            case REGISTER_TYPE_UINT16_ARRAY:
                b_is_valid = validate_uint16_data(p_entry, p_data);
            break;

            case REGISTER_TYPE_UINT32:
            case REGISTER_TYPE_UINT32_ARRAY:
                b_is_valid = validate_uint32_data(p_entry, p_data);
            break;

            case REGISTER_TYPE_FLOAT:
            case REGISTER_TYPE_FLOAT_ARRAY:
                b_is_valid = validate_float_data(p_entry, p_data);
            break;

            case REGISTER_TYPE_STRING:
                b_is_valid = validate_string_data(p_entry, p_data);
            break;

            case REGISTER_TYPE_RESERVED:
                /* @no_action Reserved entries have no stored value. */
            break;
            default:
                /* @no_action Keep unsupported types invalid. */
            break;
        }
    }
    return b_is_valid;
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
#define NVM_MAXIMUM_ENTRY_SIZE_BYTES (@NVM_MAXIMUM_ENTRY_SIZE_BYTES@U)`,
    offset: `    uint16_t     nvm_offset;`,
    scalar: `            write_nvm_if_used(p_entry->nvm_offset);`,
    array: `            write_nvm_if_used(s_register_table_slave[MODBUS_INDEX_@MACRO_NAME@].nvm_offset);`,
    string: `            write_nvm_if_used(s_register_table_slave[MODBUS_INDEX_@MACRO_NAME@].nvm_offset);`,
    changed: `    modbus_bool_t b_has_nvm_changes = MODBUS_FALSE;`,
    compare: `            if (p_entry->nvm_offset != NVM_OFFSET_UNUSED)
            {
                b_has_nvm_changes = MODBUS_TRUE;
            }`,
    commit: `    if (b_has_nvm_changes != MODBUS_FALSE)
    {
        modbus_register_nvm_mark_pending();
    }`,
    types: `typedef enum
{
    MODBUS_NVM_CAPTURE_UNCHANGED = 0,
    MODBUS_NVM_CAPTURE_CAPTURED,
    MODBUS_NVM_CAPTURE_INVALID_ARGUMENT,
    MODBUS_NVM_CAPTURE_BUFFER_TOO_SMALL,
    MODBUS_NVM_CAPTURE_STORAGE_ERROR
} modbus_nvm_capture_result_t;

typedef enum
{
    MODBUS_NVM_RESTORE_OK = 0,
    MODBUS_NVM_RESTORE_REPAIRED,
    MODBUS_NVM_RESTORE_INVALID_ARGUMENT,
    MODBUS_NVM_RESTORE_SIZE_MISMATCH,
    MODBUS_NVM_RESTORE_STORAGE_ERROR
} modbus_nvm_restore_result_t;
`,
    api: `void modbus_register_nvm_mark_pending(void);
/**
 * @pre Provide at least NVM_TOTAL_SIZE writable bytes.
 * @note Capture clears the dirty flag only after copying.
 * @warning Keep the image stable until storage completes.
 */
modbus_nvm_capture_result_t modbus_register_nvm_capture_if_changed(
    modbus_uint8_t * const p_destination, const uint16_t capacity);
/**
 * @pre Supply exactly NVM_TOTAL_SIZE bytes with matching NVM offsets,
 * types and native numeric representation.
 * @warning Check compatibility before restoring an older image.
 * @note Invalid entries revert to defaults and request saving.
 */
modbus_nvm_restore_result_t modbus_register_nvm_restore(
    const modbus_uint8_t * const p_source, const uint16_t size);
`,
    dirty: `        modbus_register_nvm_mark_pending();`,
    state: `static modbus_bool_t sb_is_nvm_pending = MODBUS_FALSE;

${NVM_VALIDATION_SOURCE}`,
    storage: `/**
 * @pre The generated map and RAM locations stay fixed during a transfer.
 * @note Check the whole image before writing bytes or clearing dirty.
 */
static modbus_bool_t nvm_storage_is_ready(void)
{
    uint16_t register_table_index = 0U;
    modbus_bool_t b_is_ready = MODBUS_TRUE;

    while ((register_table_index < MODBUS_REGISTER_TABLE_COUNT) && (b_is_ready != MODBUS_FALSE))
    {
        const register_table_entry_t * const p_entry = &s_register_table_slave[register_table_index];
        if (nvm_entry_is_valid(p_entry) != MODBUS_FALSE)
        {
            if (modbus_register_bytes(p_entry) == (void *)0)
            {
                b_is_ready = MODBUS_FALSE;
            }
        }
        ++register_table_index;
    }
    return b_is_ready;
}

void modbus_register_nvm_mark_pending(void)
{
    sb_is_nvm_pending = MODBUS_TRUE;
}
`,
    transfer: `modbus_nvm_capture_result_t modbus_register_nvm_capture_if_changed(
    modbus_uint8_t * const p_destination, const uint16_t capacity)
{
    modbus_nvm_capture_result_t result;

    if ((void *)0 == p_destination)
    {
        result = MODBUS_NVM_CAPTURE_INVALID_ARGUMENT;
    }
    else if (capacity < (uint16_t)NVM_TOTAL_SIZE)
    {
        result = MODBUS_NVM_CAPTURE_BUFFER_TOO_SMALL;
    }
    else if (MODBUS_FALSE == sb_is_nvm_pending)
    {
        result = MODBUS_NVM_CAPTURE_UNCHANGED;
    }
    else if (MODBUS_FALSE == nvm_storage_is_ready())
    {
        result = MODBUS_NVM_CAPTURE_STORAGE_ERROR;
    }
    else
    {
        uint16_t register_table_index;

        (void)memset(p_destination, 0xFF, (uint16_t)NVM_TOTAL_SIZE);
        for (register_table_index = 0U; register_table_index < MODBUS_REGISTER_TABLE_COUNT; ++register_table_index)
        {
            const register_table_entry_t * const p_entry = &s_register_table_slave[register_table_index];
            if (nvm_entry_is_valid(p_entry) != MODBUS_FALSE)
            {
                (void)memmove(&p_destination[p_entry->nvm_offset], modbus_register_bytes(p_entry), p_entry->size);
            }
        }
        sb_is_nvm_pending = MODBUS_FALSE;
        result = MODBUS_NVM_CAPTURE_CAPTURED;
    }
    return result;
}

static modbus_bool_t nvm_restore_entry(const uint16_t register_table_index, const modbus_uint8_t * const p_source)
{
    modbus_bool_t b_is_repaired = MODBUS_FALSE;
    const register_table_entry_t * const p_entry = &s_register_table_slave[register_table_index];

    if (nvm_entry_is_valid(p_entry) != MODBUS_FALSE)
    {
        const modbus_uint8_t * const p_data = &p_source[p_entry->nvm_offset];
        ${enumValidation ? "" : "const "}modbus_bool_t b_is_valid = nvm_data_is_valid(p_entry, p_data);${enumValidation}

        if (b_is_valid != MODBUS_FALSE)
        {
            (void)memmove(modbus_register_bytes(p_entry), p_data, p_entry->size);
        }
        else
        {
            reset_entry(p_entry);
            b_is_repaired = MODBUS_TRUE;
        }
    }
    return b_is_repaired;
}

modbus_nvm_restore_result_t modbus_register_nvm_restore(
    const modbus_uint8_t * const p_source, const uint16_t size)
{
    modbus_nvm_restore_result_t result;

    if ((void *)0 == p_source)
    {
        result = MODBUS_NVM_RESTORE_INVALID_ARGUMENT;
    }
    else if (size != (uint16_t)NVM_TOTAL_SIZE)
    {
        result = MODBUS_NVM_RESTORE_SIZE_MISMATCH;
    }
    else if (MODBUS_FALSE == nvm_storage_is_ready())
    {
        result = MODBUS_NVM_RESTORE_STORAGE_ERROR;
    }
    else
    {
        uint16_t register_table_index;
        modbus_bool_t b_is_repaired = MODBUS_FALSE;

        for (register_table_index = 0U; register_table_index < MODBUS_REGISTER_TABLE_COUNT; ++register_table_index)
        {
            if (nvm_restore_entry(register_table_index, p_source) != MODBUS_FALSE)
            {
                b_is_repaired = MODBUS_TRUE;
            }
        }
        sb_is_nvm_pending = b_is_repaired;
        result = (b_is_repaired != MODBUS_FALSE) ? MODBUS_NVM_RESTORE_REPAIRED : MODBUS_NVM_RESTORE_OK;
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

function generateNvm(project: RegmapDocument, entries: readonly GeneratorEntry[], reset: string, nv: Persistence): GeneratedFiles {
  const groups = project.resetGroupDefs ?? [];
  const header = `#ifndef MODBUS_REGISTER_NVM_SLAVE_H
#define MODBUS_REGISTER_NVM_SLAVE_H

#include "modbus_reg_map_slave.h"

typedef enum
{
${groups.map(group => "    MODBUS_RESET_GROUP_" + group.id.toUpperCase() + ",").join("\n")}
    MODBUS_RESET_GROUP_COUNT
} modbus_reset_group_t;

typedef enum
{
    MODBUS_RESET_OK = 0,
    MODBUS_RESET_INVALID_GROUP
} modbus_reset_result_t;

${nv.types}
/**
 * @file
 * @pre Call these APIs in one execution context, outside compound RAM updates.
 */

/** @note Boot preparation does not request saving. */
void modbus_register_load_defaults(void);
/**
 * @note Reset the selected group in RAM and request saving when persistence
 * is enabled.
 */
modbus_reset_result_t modbus_register_reset_defaults(const modbus_reset_group_t group);
${nv.api}
#endif /* MODBUS_REGISTER_NVM_SLAVE_H */
`;
  requireEnumPolicy(header, "modbus_reset_group_t",
    [...groups.map(group => "MODBUS_RESET_GROUP_" + group.id.toUpperCase()), "MODBUS_RESET_GROUP_COUNT"]);
  const members = groups.map(group => entries.filter(entry => entry.resetGroups.includes(group.id)));
  const declarations = members.map((items, i) => items.length ?
    `    static const uint16_t s_reset_group_${i}[] = {\n${items.map(entry => "        " + indexMacro(entry) + ",").join("\n")}\n    };\n` : "").join("\n");
  const cases = groups.map((group, i) => `        case MODBUS_RESET_GROUP_${group.id.toUpperCase()}:
            p_indices = ${members[i].length ? "s_reset_group_" + i : "(void *)0"};
            count = ${members[i].length}U;
        break;`).join("\n");
  const source = `#include "modbus_reg_nvm_slave.h"
#include "modbus_reg_map_slave_internal.h"
#include "modbus_reg_idx_slave.h"
#include <string.h>

${nv.state}
static void reset_entry(const register_table_entry_t * const p_entry)
{
${reset}
}

${nv.storage}
void modbus_register_load_defaults(void)
{
    uint16_t register_table_index;

    for (register_table_index = 0U; register_table_index < MODBUS_REGISTER_TABLE_COUNT; ++register_table_index)
    {
        reset_entry(&s_register_table_slave[register_table_index]);
    }
}

modbus_reset_result_t modbus_register_reset_defaults(const modbus_reset_group_t group)
{
${groups.length ? `${declarations}    const uint16_t * p_indices = (void *)0;
    uint16_t count;
    modbus_reset_result_t result = MODBUS_RESET_OK;

    switch (group)
    {
${cases}
        case MODBUS_RESET_GROUP_COUNT:
            result = MODBUS_RESET_INVALID_GROUP;
        break;
        default:
            result = MODBUS_RESET_INVALID_GROUP;
        break;
    }
    if (MODBUS_RESET_OK == result)
    {
        uint16_t reset_index;

        for (reset_index = 0U; reset_index < count; ++reset_index)
        {
            const register_table_entry_t * const p_entry = &s_register_table_slave[p_indices[reset_index]];
            reset_entry(p_entry);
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
