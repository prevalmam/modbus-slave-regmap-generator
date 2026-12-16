const NVM_VALIDATION_SOURCE = String.raw`static uint8_t nvm_entry_is_valid(const reg_table_entry_t *entry)
{
    uint8_t valid = 0U;

    if ((entry->nvm_offset != NVM_OFFSET_UNUSED) &&
        (entry->type != REG_TYPE_RESERVED) &&
        (entry->size != 0U) &&
        (entry->nvm_offset < (uint16_t)NVM_TOTAL_SIZE) &&
        (entry->size <= (uint16_t)((uint16_t)NVM_TOTAL_SIZE - entry->nvm_offset))) {
        valid = 1U;
    }
    return valid;
}

static uint8_t validate_u16_data(const reg_table_entry_t *entry,
                                                    const uint8_t *data)
{
    uint8_t valid = 0U;

    if ((entry->length != 0U) &&
        (entry->size == (uint16_t)(entry->length * (uint16_t)sizeof(uint16_t)))) {
        uint16_t i = 0U;
@if_uint16@        uint16_t min_value;@end@
        uint16_t max_value;

@if_uint16@        min_value = @min_uint16@;@end@
        max_value = @max_uint16@;
        valid = 1U;
        while ((valid != 0U) && (i < entry->length)) {
            uint16_t value;

            (void)memcpy((unsigned char *)&value, &data[(uint16_t)(i * (uint16_t)sizeof(uint16_t))], sizeof(value));
            if (@if_uint16@(value < min_value) || @end@(value > max_value)) {
                valid = 0U;
            }
            ++i;
        }
    }
    return valid;
}

static uint8_t validate_u32_data(const reg_table_entry_t *entry,
                                                    const uint8_t *data)
{
    uint8_t valid = 0U;

    if ((entry->length != 0U) &&
        (entry->size == (uint16_t)(entry->length * (uint16_t)sizeof(uint32_t)))) {
        uint16_t i = 0U;
@if_uint32@        uint32_t min_value;@end@
        uint32_t max_value;

@if_uint32@        min_value = @min_uint32@;@end@
        max_value = @max_uint32@;
        valid = 1U;
        while ((valid != 0U) && (i < entry->length)) {
            uint32_t value;

            (void)memcpy((unsigned char *)&value, &data[(uint16_t)(i * (uint16_t)sizeof(uint32_t))], sizeof(value));
            if (@if_uint32@(value < min_value) || @end@(value > max_value)) {
                valid = 0U;
            }
            ++i;
        }
    }
    return valid;
}

static uint8_t validate_float_data(const reg_table_entry_t *entry,
                                                      const uint8_t *data)
{
    uint8_t valid = 0U;

    if ((entry->length != 0U) &&
        (entry->size == (uint16_t)(entry->length * (uint16_t)sizeof(float)))) {
        uint16_t i = 0U;
        float min_value;
        float max_value;

        min_value = @min_float@;
        max_value = @max_float@;
        valid = 1U;
        while ((valid != 0U) && (i < entry->length)) {
            float value;

            (void)memcpy((unsigned char *)&value, &data[(uint16_t)(i * (uint16_t)sizeof(float))], sizeof(value));
            if ((value != value) || (value < min_value) || (value > max_value)) {
                valid = 0U;
            }
            ++i;
        }
    }
    return valid;
}

static uint8_t validate_string_data(const reg_table_entry_t *entry,
                                                       const uint8_t *data)
{
    uint8_t valid = 0U;

    if ((entry->size != 0U) && (entry->length == entry->size)) {
        valid = (modbus_string_field_is_valid((const char *)data, entry->size) != 0) ? 1U : 0U;
    }
    return valid;
}

static uint8_t nvm_data_is_valid(const reg_table_entry_t *entry,
                                                    const uint8_t *data)
{
    uint8_t valid = 0U;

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

function generateNvm(project: RegmapDocument, entries: readonly GeneratorEntry[], reset: string): GeneratedFiles {
  const groups = project.resetGroupDefs ?? [];
  const header = `#ifndef MODBUS_REG_NVM_SLAVE_H
#define MODBUS_REG_NVM_SLAVE_H

#include <stdint.h>

typedef enum {
${groups.map(group => "    MODBUS_RESET_GROUP_" + group.id.toUpperCase() + ",").join("\n")}
    MODBUS_RESET_GROUP_COUNT
} modbus_reset_group_t;

typedef enum {
    MODBUS_RESET_OK = 0,
    MODBUS_RESET_INVALID_GROUP
} modbus_reset_result_t;

typedef enum {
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

/* Call these APIs in one execution context, outside compound RAM updates. */
/* Boot preparation; does not request saving. */
void modbus_reg_load_defaults(void);
/* Successful INIT always requests saving, including unchanged/RAM-only values. */
modbus_reset_result_t modbus_reg_reset_defaults(modbus_reset_group_t group);
void modbus_reg_nvm_mark_dirty(void);
/* Synchronous copy into caller-owned storage; consumes dirty only on success. */
modbus_nvm_capture_result_t modbus_reg_nvm_capture_if_changed(
    uint8_t *dst, uint16_t capacity);
/* Exact-size image; invalid entries use their defaults and request saving. */
modbus_nvm_restore_result_t modbus_reg_nvm_restore(
    const uint8_t *src, uint16_t size);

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
  const withEnums = entries.some(entry => entry.definition);
  const enumValidation = withEnums ? `
        if ((valid != 0U) && (entry->type == REG_TYPE_UINT16) && (entry->length == 1U)) {
            uint16_t raw;

            (void)memcpy((unsigned char *)&raw, data, sizeof(raw));
            valid = (uint8_t)modbus_reg_enum_wire_value_is_valid(i, raw);
        }` : "";
  const source = `#include "modbus_reg_nvm_slave.h"
#include "modbus_reg_map_slave_internal.h"
#include "modbus_reg_idx_slave.h"
${withEnums ? ENUM_INTERNAL_INCLUDE + "\n" : ""}#include <string.h>

static uint8_t s_nvm_dirty = 0U;

${NVM_VALIDATION_SOURCE}
static void reset_entry(const reg_table_entry_t *entry)
{
${reset}
}

/* The generated map and RAM locations are immutable during a transfer.
 * Check the entire image before touching destination bytes or consuming dirty. */
static uint8_t nvm_storage_is_ready(void)
{
    uint16_t i;
    uint8_t ready = 1U;
    const reg_table_entry_t *entry;

    for (i = 0U; (i < g_reg_table_slave_size) && (ready != 0U); ++i) {
        entry = &g_reg_table_slave[i];
        if ((nvm_entry_is_valid(entry) != 0U) &&
            (modbus_reg_bytes(entry) == (void *)0)) {
            ready = 0U;
        }
    }
    return ready;
}

void modbus_reg_nvm_mark_dirty(void)
{
    s_nvm_dirty = 1U;
}

void modbus_reg_load_defaults(void)
{
    uint16_t i;

    for (i = 0U; i < g_reg_table_slave_size; ++i) {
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
        modbus_reg_nvm_mark_dirty();
    }
    return result;` : `    (void)group;
    return MODBUS_RESET_INVALID_GROUP;`}
}

modbus_nvm_capture_result_t modbus_reg_nvm_capture_if_changed(
    uint8_t *dst, uint16_t capacity)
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
        for (i = 0U; i < g_reg_table_slave_size; ++i) {
            entry = &g_reg_table_slave[i];
            if (nvm_entry_is_valid(entry) != 0U) {
                (void)memcpy(&dst[entry->nvm_offset], modbus_reg_bytes(entry), entry->size);
            }
        }
        s_nvm_dirty = 0U;
        result = MODBUS_NVM_CAPTURE_CAPTURED;
    }
    return result;
}

static uint8_t nvm_restore_entry(uint16_t i, const uint8_t *src)
{
    uint8_t repaired = 0U;
    const reg_table_entry_t *entry;

    entry = &g_reg_table_slave[i];
    if (nvm_entry_is_valid(entry) != 0U) {
        uint8_t valid;
        const uint8_t *data;

        data = &src[entry->nvm_offset];
        valid = nvm_data_is_valid(entry, data);${enumValidation}
        if (valid != 0U) {
            (void)memcpy(modbus_reg_bytes(entry), data, entry->size);
        } else {
            reset_entry(entry);
            repaired = 1U;
        }
    }
    return repaired;
}

modbus_nvm_restore_result_t modbus_reg_nvm_restore(
    const uint8_t *src, uint16_t size)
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
        uint8_t repaired = 0U;

        for (i = 0U; i < g_reg_table_slave_size; ++i) {
            if (nvm_restore_entry(i, src) != 0U) {
                repaired = 1U;
            }
        }
        s_nvm_dirty = repaired;
        result = (repaired != 0U) ? MODBUS_NVM_RESTORE_REPAIRED : MODBUS_NVM_RESTORE_OK;
    }
    return result;
}
`;
  return {"modbus_reg_nvm_slave.h": header, "modbus_reg_nvm_slave.c": source};
}
