/* C fragments ported from the Python generator at 327684e. Whitespace is part of the trace. */

const REGMAP_HEADER = String.raw`#ifndef MODBUS_REGISTER_MAP_SLAVE_H
#define MODBUS_REGISTER_MAP_SLAVE_H

/**
 * @file
 * @pre Use C89 syntax, 8-bit bytes and exact-width types from stdint.h.
 */
#include <stdint.h>

@SCALAR_TYPES@

/* Array length macros */
@LENGTH_DEFS@
@persist_map@

#endif
`;

const STRING_LENGTH_IMPL = String.raw`static uint16_t modbus_string_field_length(const char * const p_data,
    const uint16_t field_size)
{
    uint16_t length = 0U;

    if (p_data != (void *)0)
    {
        while ((length < field_size) && (p_data[length] != '\0'))
        {
            ++length;
        }
    }
    return length;
}

`;

const REGMAP_INTERNAL_HEADER = String.raw`#ifndef MODBUS_REGISTER_MAP_SLAVE_INTERNAL_H
#define MODBUS_REGISTER_MAP_SLAVE_INTERNAL_H

/* Generated implementation only. Application code uses the public APIs. */
#include "modbus_reg_map_slave.h"

typedef enum
{
    REGISTER_TYPE_UINT16,
    REGISTER_TYPE_UINT32,
    REGISTER_TYPE_FLOAT,
    REGISTER_TYPE_STRING,
    REGISTER_TYPE_UINT16_ARRAY,
    REGISTER_TYPE_UINT32_ARRAY,
    REGISTER_TYPE_FLOAT_ARRAY,
    REGISTER_TYPE_RESERVED
} register_type_t;

typedef enum
{
    ACCESS_READ,
    ACCESS_WRITE,
    ACCESS_READ_WRITE,
    ACCESS_INTERNAL
} access_mode_t;

/**
 * @warning Both size in bytes and length in elements must fit in uint16_t.
 * Before increasing array limits, review both fields, size calculations
 * and Modbus transfer limits for a complete entry.
 */
typedef struct
{
    uint16_t     modbus_address;
@persist_offset@
    uint16_t     size;
    uint16_t     value_index;
    register_type_t   type;
    uint16_t     length;
    access_mode_t access;
} register_table_entry_t;

#define MODBUS_REGISTER_TABLE_COUNT (@REGISTER_TABLE_COUNT@U)

@STORAGE@

#endif
`;

const STRING_FIELD_VALIDATOR = String.raw`static modbus_bool_t modbus_string_field_is_valid(const char * const p_data,
                                        const uint16_t field_size)
{
    modbus_bool_t b_is_valid = MODBUS_FALSE;

    if ((p_data != (void *)0) && (field_size != 0U))
    {
        uint16_t char_index = 0U;
        modbus_bool_t b_has_nul = MODBUS_FALSE;

        b_is_valid = MODBUS_TRUE;
        while ((char_index < field_size) && (b_is_valid != MODBUS_FALSE))
        {
            /* cast: Unsigned bytes keep negative char values outside ASCII. */
            const modbus_uint8_t char_code = (modbus_uint8_t)p_data[char_index];

            if (0U == char_code)
            {
                b_has_nul = MODBUS_TRUE;
            }
            else if ((b_has_nul != MODBUS_FALSE) || (char_code < 0x20U) || (char_code > 0x7EU))
            {
                b_is_valid = MODBUS_FALSE;
            }
            else
            {
                /* @no_action ASCII printable character. */
            }
            ++char_index;
        }
    }
    return b_is_valid;
}
`;

const ACCESS_HEADER_START = String.raw`#ifndef MODBUS_REGISTER_ACCESS_SLAVE_H
#define MODBUS_REGISTER_ACCESS_SLAVE_H

#include "modbus_reg_map_slave.h"

/* Access constants and function prototypes */`;

const ACCESS_SOURCE_START = String.raw`#include "modbus_reg_access_slave.h"
#include "modbus_reg_map_slave_internal.h"
#include "modbus_reg_idx_slave.h"
#include "modbus_reg_nvm_slave.h"`;

const ACCESS_NVM_HELPER = String.raw`
/* Access function implementations */

static void write_nvm_if_used(const uint16_t offset)
{
    if (offset != NVM_OFFSET_UNUSED)
    {
        modbus_register_nvm_mark_pending();
    }
}
`;

const ACCESS_STRING_HELPERS = String.raw`static uint16_t slave_string_length_limited(const char * const p_value, const uint16_t maximum_size)
{
    uint16_t length = 0U;

    if ((void *)0 == p_value)
    {
        length = maximum_size;
    }
    else
    {
        while ((length < maximum_size) && (p_value[length] != '\0'))
        {
            ++length;
        }
    }
    return length;
}

static modbus_bool_t slave_is_valid_string_value(const char * const p_value, const uint16_t maximum_chars)
{
    modbus_bool_t b_is_valid = MODBUS_FALSE;

    if ((p_value != (void *)0) && (maximum_chars != 0U))
    {
        uint16_t char_index = 0U;
        /* cast: Unsigned bytes keep negative char values outside ASCII. */
        modbus_uint8_t char_code = (modbus_uint8_t)p_value[char_index];

        while ((char_index < maximum_chars) && (char_code >= 0x20U) && (char_code <= 0x7EU))
        {
            ++char_index;
            /* cast: Unsigned bytes keep negative char values outside ASCII. */
            char_code = (modbus_uint8_t)p_value[char_index];
        }
        if (0U == char_code)
        {
            b_is_valid = MODBUS_TRUE;
        }
    }
    return b_is_valid;
}
`;

const STRING_COMPARISON = String.raw`/**
 * @pre Both fields are validated and zero-padded after the first NUL.
 * @note Stop at a mismatch or matching NUL. Full fields may lack a NUL.
 */
static modbus_bool_t is_same_string_field(const char * const p_left, const char * const p_right, const uint16_t size)
{
    uint16_t char_index = 0U;
    modbus_bool_t b_is_same = MODBUS_TRUE;
    modbus_bool_t b_is_finished = MODBUS_FALSE;

    while ((char_index < size) && (MODBUS_FALSE == b_is_finished))
    {
        if (p_left[char_index] != p_right[char_index])
        {
            b_is_same = MODBUS_FALSE;
            b_is_finished = MODBUS_TRUE;
        }
        else if ('\0' == p_left[char_index])
        {
            b_is_finished = MODBUS_TRUE;
        }
        else
        {
            /* @no_action */
        }
        ++char_index;
    }
    return b_is_same;
}
`;

const PARSER_HEADER = String.raw`#ifndef MODBUS_PARSER_H
#define MODBUS_PARSER_H

#include "modbus_reg_map_slave.h"

#define MODBUS_EXCEPTION_SLAVE_DEVICE_BUSY  (0x06U)

/**
 * @warning The reply buffer is valid only during this call. Complete the
 * send or copy all bytes including the CRC before returning, even for DMA.
 */
extern void modbus_port_request_send(const modbus_uint8_t * const p_frame, const uint16_t length);

/**
 * @note The port selects accepted addresses before CRC validation.
 * Return nonzero to accept. Address zero selects broadcast writes.
 */
modbus_uint8_t modbus_user_accept_slave_address(const modbus_uint8_t address);

void modbus_send_exception_response(const modbus_uint8_t slave_address, const modbus_uint8_t function_code, const modbus_uint8_t exception_code);

/**
 * @pre The port supplies one complete RTU frame from address through CRC.
 * Keep all length bytes readable and unchanged until return.
 * @pre Serialize parsing, setters and NVM capture in one execution context.
 * @see MODBUS over Serial Line V1.02, section 2.5.1.1 for frame boundaries.
 */
void modbus_parse_and_reply(const modbus_uint8_t * const p_rx_buffer, const uint16_t length);

#endif /* MODBUS_PARSER_H */
`;

const READ_WORDS = String.raw`            for (element_index = 0U; element_index < p_entry->length; ++element_index)
            {
                const uint16_t raw_value = s_modbus_ram_uint16[p_entry->value_index + element_index];
                p_tx_buffer[used] = (modbus_uint8_t)(raw_value >> 8U);
                ++used;
                p_tx_buffer[used] = (modbus_uint8_t)(raw_value & 0xFFU);
                ++used;
            }`;

const PARSER_SOURCE = String.raw`#include "modbus_parser.h"
#include "modbus_reg_map_slave_internal.h"
#include "modbus_reg_idx_slave.h"
#include "modbus_reg_nvm_slave.h"
#include "modbus_reg_write_guard_slave.h"
#include <string.h>

/**
 * @see MODBUS Application Protocol Specification V1.1b3, section 6.3.
 * Read up to 125 registers.
 */
#define MODBUS_FUNCTION_READ_HOLDING_REGISTERS      (0x03U)
/**
 * @see MODBUS Application Protocol Specification V1.1b3, section 6.6.
 * Write one register.
 */
#define MODBUS_FUNCTION_WRITE_SINGLE_REGISTER       (0x06U)
/**
 * @see MODBUS Application Protocol Specification V1.1b3, section 6.8.1.
 * Only Return Query Data is supported.
 */
#define MODBUS_FUNCTION_DIAGNOSTICS            (0x08U)
/**
 * @see MODBUS Application Protocol Specification V1.1b3, section 6.12.
 * Write up to 123 registers.
 */
#define MODBUS_FUNCTION_WRITE_MULTIPLE_REGISTERS    (0x10U)

/**
 * @see MODBUS Application Protocol Specification V1.1b3, section 7.
 */
#define MODBUS_EXCEPTION_ILLEGAL_FUNCTION        (0x01U)
#define MODBUS_EXCEPTION_ILLEGAL_DATA_ADDRESS    (0x02U)
#define MODBUS_EXCEPTION_ILLEGAL_DATA_VALUE      (0x03U)

/** @note The eight-byte minimum applies to the supported requests. */
#define MODBUS_MINIMUM_FRAME_LENGTH            (8U)  /* address + func + data + CRC */
/** @see MODBUS over Serial Line V1.02, section 2.5.1 for the RTU limit. */
#define MODBUS_MAXIMUM_FRAME_LENGTH            (256U)
#define MODBUS_WRITE_MULTIPLE_HEADER_LENGTH   (7U)  /* 7 = address(1) + func(1) + start(2) + count(2) + byte count(1) */
#define MODBUS_WRITE_MULTIPLE_MAXIMUM_REGISTER_COUNT        (${MAX_WRITE_REGISTERS}U)

#define MODBUS_ADDRESS_SIZE_BYTES (1U)
#define MODBUS_CRC_SIZE_BYTES     (2U)

#define MODBUS_REGISTER_SIZE_BYTES    (${REGISTER_BYTES}U)
#define MODBUS_UINT32_SIZE_BYTES    (2U * MODBUS_REGISTER_SIZE_BYTES)
#define MODBUS_BITS_PER_BYTE     (8U)
/**
 * @see MODBUS over Serial Line V1.02, Appendix B for CRC initialization
 * and the reflected polynomial. Section 2.5.1.2 places the low byte first.
 */
#define MODBUS_CRC_INITIAL       (0xFFFFU)
#define MODBUS_CRC_POLYNOMIAL    (0xA001U)
#define MODBUS_MAXIMUM_DATA_LENGTH   (MODBUS_WRITE_MULTIPLE_MAXIMUM_REGISTER_COUNT * MODBUS_REGISTER_SIZE_BYTES)

static void modbus_send_write_single_ack(const modbus_uint8_t slave_address, const uint16_t address, const modbus_uint8_t * const p_value);

static void modbus_send_frame(const modbus_uint8_t slave_address, const modbus_uint8_t * const p_frame, const uint16_t length);

static void modbus_send_echo_response(const modbus_uint8_t slave_address, const modbus_uint8_t * const p_rx_buffer, const uint16_t length);
static void modbus_send_write_multiple_ack(const modbus_uint8_t slave_address, const uint16_t start_address, const uint16_t register_count);
static int16_t write_multiple_modbus_registers(const uint16_t start_address, const uint16_t register_count, const modbus_uint8_t * const p_data);
static modbus_bool_t modbus_validate_crc(const modbus_uint8_t * const p_frame, const uint16_t length);

static uint16_t modbus_append_crc(modbus_uint8_t * const p_frame, const uint16_t length_without_crc);

static const register_table_entry_t * find_read_entry_at_address(const uint32_t address,
                                                         const uint32_t end_address,
                                                         uint16_t * const p_cursor);

static const register_table_entry_t * find_read_entry_at_address(const uint32_t address,
                                                         const uint32_t end_address,
                                                         uint16_t * const p_cursor)
{
    uint16_t register_table_index;
    uint16_t remaining;
    const register_table_entry_t * p_entry = (void *)0;
    const register_table_entry_t * p_found = (void *)0;

    register_table_index = *p_cursor;
    remaining = MODBUS_REGISTER_TABLE_COUNT;
    while (remaining != 0U)
    {
        --remaining;
        if (register_table_index >= MODBUS_REGISTER_TABLE_COUNT)
        {
            register_table_index = 0U;
        }
        p_entry = &s_register_table_slave[register_table_index];
        ++register_table_index;
        if ((p_entry->access != ACCESS_INTERNAL) &&
            (p_entry->access != ACCESS_WRITE) &&
            (p_entry->modbus_address == address))
        {
            /* cast: A 16-bit byte count divided by two still fits. */
            const uint16_t total_register_count = (uint16_t)(p_entry->size / MODBUS_REGISTER_SIZE_BYTES);
            if ((total_register_count != 0U) &&
                ((address + total_register_count) <= end_address))
            {
                *p_cursor = register_table_index;
                p_found = p_entry;
                remaining = 0U;
            }
        }
    }
    return p_found;
}

static void modbus_send_frame(const modbus_uint8_t slave_address, const modbus_uint8_t * const p_frame, const uint16_t length)
{
    /**
     * @note No slave may answer a broadcast on the shared bus.
     * @see MODBUS over Serial Line V1.02, sections 2.1 and 2.2.
     */
    if (slave_address != 0U)
    {
        modbus_port_request_send(p_frame, length);
    }
}

static int16_t append_read_entry(const register_table_entry_t * const p_entry, modbus_uint8_t * const p_tx_buffer, uint16_t * const p_position)
{
    int16_t result = 0;
    uint16_t used = *p_position;
    uint16_t element_index;
    const modbus_uint8_t * p_source = (void *)0;

    switch (p_entry->type)
    {
        case REGISTER_TYPE_UINT16:
        case REGISTER_TYPE_UINT16_ARRAY:
@READ_WORDS@
        break;

        case REGISTER_TYPE_UINT32:
        case REGISTER_TYPE_UINT32_ARRAY:
        case REGISTER_TYPE_FLOAT:
        case REGISTER_TYPE_FLOAT_ARRAY:
            p_source = modbus_register_bytes(p_entry);
            if ((void *)0 == p_source)
            {
                result = -1;
            }
            else
            {
                /**
                 * @see MODBUS Application Protocol V1.1b3, section 4.2 for
                 * high-byte-first encoding within each register.
                 * @note This generator also sends the high register first
                 * for each 32-bit value.
                 */
                for (element_index = 0U; element_index < p_entry->length; ++element_index)
                {
                    uint32_t raw_value;
                    /* cast: Read one 32-bit word as four object bytes. */
                    (void)memmove((modbus_uint8_t *)&raw_value, &p_source[element_index * 4U], sizeof(raw_value));
                    p_tx_buffer[used] = (modbus_uint8_t)(raw_value >> 24U);
                    ++used;
                    p_tx_buffer[used] = (modbus_uint8_t)((raw_value >> 16U) & 0xFFU);
                    ++used;
                    p_tx_buffer[used] = (modbus_uint8_t)((raw_value >> 8U) & 0xFFU);
                    ++used;
                    p_tx_buffer[used] = (modbus_uint8_t)(raw_value & 0xFFU);
                    ++used;
                }
            }
        break;

        case REGISTER_TYPE_STRING:
            p_source = modbus_register_bytes(p_entry);
            if ((void *)0 == p_source)
            {
                result = -1;
            }
            else
            {
                /* cast: Even byte length bounds the two-byte stride. */
                for (element_index = 0U; element_index < p_entry->length; element_index = (uint16_t)(element_index + MODBUS_REGISTER_SIZE_BYTES))
                {
                    p_tx_buffer[used] = p_source[element_index];
                    ++used;
                    p_tx_buffer[used] = p_source[element_index + 1U];
                    ++used;
                }
            }
        break;

        case REGISTER_TYPE_RESERVED:
            for (element_index = 0U; element_index < p_entry->length; ++element_index)
            {
                p_tx_buffer[used] = 0x00U;
                ++used;
                p_tx_buffer[used] = 0x00U;
                ++used;
            }
        break;

        default:
            result = -1;
        break;
    }
    if (0 == result)
    {
        *p_position = used;
    }
    return result;
}

static void read_modbus_registers(const modbus_uint8_t slave_address, const uint16_t start_address, const uint16_t register_count)
{
    uint32_t expected;
    uint16_t cursor;
    uint16_t first_index;
    modbus_uint8_t tx_buffer[256];
    uint16_t used = 0U;
    int16_t result = 0;

    /* A read through address 65535 has an exclusive endpoint of 65536. */
    const uint32_t end_address = (uint32_t)start_address + (uint32_t)register_count;

    if (end_address > 0x10000UL)
    {
        result = -1;
    }

    /* Validate the entire range before reading any RAM values. */
    cursor = 0U;
    first_index = 0U;
    expected = start_address;
    while ((0 == result) && (expected != end_address))
    {
        const register_table_entry_t * const p_entry = find_read_entry_at_address(expected, end_address, &cursor);

        if ((void *)0 == p_entry)
        {
            result = -1;
        }
        else
        {
            if (expected == start_address)
            {
                /* cast: A match advances the cursor before it is returned. */
                first_index = (uint16_t)(cursor - 1U);
            }
            expected += (uint32_t)p_entry->size / MODBUS_REGISTER_SIZE_BYTES;
        }
    }

    if (0 == result)
    {
        tx_buffer[used] = slave_address;
        ++used;
        tx_buffer[used] = 0x03U;
        ++used;
        /* cast: At most 125 registers need 250 bytes. */
        tx_buffer[used] = (modbus_uint8_t)(register_count * 2U);
        ++used;

        cursor = first_index;
        expected = start_address;
    }
    while ((0 == result) && (expected != end_address))
    {
        const register_table_entry_t * const p_entry = find_read_entry_at_address(expected, end_address, &cursor);

        if ((void *)0 == p_entry)
        {
            result = -1;
        }
        else
        {
            result = append_read_entry(p_entry, tx_buffer, &used);
            expected += (uint32_t)p_entry->size / MODBUS_REGISTER_SIZE_BYTES;
        }
    }

    if (0 == result)
    {
        const uint16_t frame_length = modbus_append_crc(tx_buffer, used);

        modbus_send_frame(slave_address, tx_buffer, frame_length);
    }
    else
    {
        modbus_send_exception_response(slave_address, MODBUS_FUNCTION_READ_HOLDING_REGISTERS, MODBUS_EXCEPTION_ILLEGAL_DATA_ADDRESS);
    }
}

static void process_read_request(const modbus_uint8_t slave_address, const modbus_uint8_t * const p_rx_buffer, const uint16_t length)
{
    if (MODBUS_MINIMUM_FRAME_LENGTH == length)
    {
        /* cast: Two unsigned bytes occupy exactly one 16-bit word. */
        const uint16_t start_address = (uint16_t)(((uint16_t)p_rx_buffer[2] << 8U) | p_rx_buffer[3]);
        /* cast: Two unsigned bytes occupy exactly one 16-bit word. */
        const uint16_t register_count = (uint16_t)(((uint16_t)p_rx_buffer[4] << 8U) | (uint16_t)p_rx_buffer[5]);

        if ((register_count < 1U) || (register_count > ${MAX_READ_REGISTERS}U))
        {
            modbus_send_exception_response(slave_address, MODBUS_FUNCTION_READ_HOLDING_REGISTERS, MODBUS_EXCEPTION_ILLEGAL_DATA_VALUE);
        }
        else
        {
            read_modbus_registers(slave_address, start_address, register_count);
        }
    }
    else
    {
        modbus_send_exception_response(slave_address, MODBUS_FUNCTION_READ_HOLDING_REGISTERS, MODBUS_EXCEPTION_ILLEGAL_DATA_VALUE);
    }
}

static void process_single_write_request(const modbus_uint8_t slave_address, const modbus_uint8_t * const p_rx_buffer, const uint16_t length)
{
    if (MODBUS_MINIMUM_FRAME_LENGTH == length)
    {
        /* cast: Two unsigned bytes occupy exactly one 16-bit word. */
        const uint16_t start_address = (uint16_t)(((uint16_t)p_rx_buffer[2] << 8U) | p_rx_buffer[3]);

        const modbus_uint8_t * const p_data = &p_rx_buffer[4];
        const int16_t status = write_multiple_modbus_registers(start_address, 1U, p_data);

        if (0 == status)
        {
            modbus_send_write_single_ack(slave_address, start_address, p_data);
            modbus_register_update_notify_master_write(start_address, 1U);
        }
        else
        {
            /* cast: Write errors use one-byte Modbus exception codes. */
            modbus_send_exception_response(slave_address, MODBUS_FUNCTION_WRITE_SINGLE_REGISTER, (modbus_uint8_t)status);
        }
    }
    else
    {
        modbus_send_exception_response(slave_address, MODBUS_FUNCTION_WRITE_SINGLE_REGISTER, MODBUS_EXCEPTION_ILLEGAL_DATA_VALUE);
    }
}

static void apply_multiple_write(const modbus_uint8_t slave_address, const uint16_t start_address, const uint16_t register_count, const modbus_uint8_t * const p_data)
{
    const int16_t status = write_multiple_modbus_registers(start_address, register_count, p_data);

    if (0 == status)
    {
        modbus_send_write_multiple_ack(slave_address, start_address, register_count);
        modbus_register_update_notify_master_write(start_address, register_count);
    }
    else
    {
        /* cast: Write errors use one-byte Modbus exception codes. */
        modbus_send_exception_response(slave_address, MODBUS_FUNCTION_WRITE_MULTIPLE_REGISTERS, (modbus_uint8_t)status);
    }
}

static void process_multiple_write_request(const modbus_uint8_t slave_address, const modbus_uint8_t * const p_rx_buffer, const uint16_t length)
{
    if (length >= (MODBUS_WRITE_MULTIPLE_HEADER_LENGTH + 2U)) /* 7 + CRC */
    {
        /* cast: Two unsigned bytes occupy exactly one 16-bit word. */
        const uint16_t start_address = (uint16_t)(((uint16_t)p_rx_buffer[2] << 8U) | (uint16_t)p_rx_buffer[3]);
        /* cast: Two unsigned bytes occupy exactly one 16-bit word. */
        const uint16_t register_count = (uint16_t)(((uint16_t)p_rx_buffer[4] << 8U) | (uint16_t)p_rx_buffer[5]);

        /* cast: At most 123 registers use 246 payload bytes. */
        /* cast: Header, payload and CRC total at most 255 bytes. */
        if ((register_count > 0U) &&
            (register_count <= MODBUS_WRITE_MULTIPLE_MAXIMUM_REGISTER_COUNT) &&
            (p_rx_buffer[6] == (modbus_uint8_t)(register_count * MODBUS_REGISTER_SIZE_BYTES)) &&
            (length == (uint16_t)(MODBUS_WRITE_MULTIPLE_HEADER_LENGTH +
                              (register_count * MODBUS_REGISTER_SIZE_BYTES) + 2U)))
        {
            const modbus_uint8_t * const p_data = &p_rx_buffer[7];

            apply_multiple_write(slave_address, start_address, register_count, p_data);
        }
        else
        {
            modbus_send_exception_response(slave_address, MODBUS_FUNCTION_WRITE_MULTIPLE_REGISTERS, MODBUS_EXCEPTION_ILLEGAL_DATA_VALUE);
        }
    }
    else
    {
        modbus_send_exception_response(slave_address, MODBUS_FUNCTION_WRITE_MULTIPLE_REGISTERS, MODBUS_EXCEPTION_ILLEGAL_DATA_VALUE);
    }
}

void modbus_parse_and_reply(const modbus_uint8_t * const p_rx_buffer, const uint16_t length)
{
    modbus_bool_t b_is_frame_valid = MODBUS_FALSE;

    if ((p_rx_buffer != (void *)0) && (length >= MODBUS_MINIMUM_FRAME_LENGTH) &&
        (length <= MODBUS_MAXIMUM_FRAME_LENGTH))
    {
        if (modbus_user_accept_slave_address(p_rx_buffer[0]) != 0U)
        {
            b_is_frame_valid = modbus_validate_crc(p_rx_buffer, length);
        }
        /**
         * @note Discard frames with CRC errors without responding.
         * @see MODBUS Application Protocol Specification V1.1b3, section 7.
         */
    }

    if (b_is_frame_valid != MODBUS_FALSE)
    {
        const modbus_uint8_t slave_address = p_rx_buffer[0];
        const modbus_uint8_t function = p_rx_buffer[1];

        switch (function)
        {
            case MODBUS_FUNCTION_READ_HOLDING_REGISTERS:  /* 0x03: Read Holding Registers */
                process_read_request(slave_address, p_rx_buffer, length);
            break;

            case MODBUS_FUNCTION_WRITE_SINGLE_REGISTER:  /* 0x06: Preset Single Register */
                process_single_write_request(slave_address, p_rx_buffer, length);
            break;

            case MODBUS_FUNCTION_DIAGNOSTICS:  /* 0x08: Diagnostics (Sub Function 0) */
                if ((length >= MODBUS_MINIMUM_FRAME_LENGTH) &&
                    (0x00U == p_rx_buffer[2]) && (0x00U == p_rx_buffer[3]))
                {
                    modbus_send_echo_response(slave_address, p_rx_buffer, length);
                }
                else
                {
                    modbus_send_exception_response(slave_address, function, MODBUS_EXCEPTION_ILLEGAL_FUNCTION);
                }
            break;

            case MODBUS_FUNCTION_WRITE_MULTIPLE_REGISTERS:  /* 0x10: Write Multiple Registers */
                process_multiple_write_request(slave_address, p_rx_buffer, length);
            break;

            default:
                modbus_send_exception_response(slave_address, function, MODBUS_EXCEPTION_ILLEGAL_FUNCTION);
            break;
        }
    }
}

static void modbus_send_echo_response(const modbus_uint8_t slave_address, const modbus_uint8_t * const p_rx_buffer, const uint16_t length)
{
    modbus_uint8_t frame[256];
    modbus_bool_t b_is_valid = MODBUS_TRUE;

    if (((void *)0 == p_rx_buffer) || (length < MODBUS_MINIMUM_FRAME_LENGTH))
    {
        b_is_valid = MODBUS_FALSE;
    }
    else if (length > (uint16_t)sizeof(frame))
    {
        b_is_valid = MODBUS_FALSE;
    }
    else
    {
        /* @no_action Valid frame length: keep b_is_valid set. */
    }

    if (b_is_valid != MODBUS_FALSE)
    {
        /* cast: The validated frame contains both CRC bytes. */
        const uint16_t length_without_crc = (uint16_t)(length - MODBUS_CRC_SIZE_BYTES);
        uint16_t byte_index;
        uint16_t frame_length;

        frame[0] = slave_address;

        for (byte_index = MODBUS_ADDRESS_SIZE_BYTES; byte_index < length_without_crc; ++byte_index)
        {
            frame[byte_index] = p_rx_buffer[byte_index];
        }

        frame_length = modbus_append_crc(frame, length_without_crc);

        modbus_send_frame(slave_address, frame, frame_length);
    }
}

@ATOMIC@static void modbus_send_write_multiple_ack(const modbus_uint8_t slave_address, const uint16_t start_address, const uint16_t register_count)
{
    modbus_uint8_t tx_buffer[8U];  /* address + func + address(2) + count(2) + CRC(2) */

    tx_buffer[0] = slave_address;
    tx_buffer[1] = MODBUS_FUNCTION_WRITE_MULTIPLE_REGISTERS;
    tx_buffer[2] = (modbus_uint8_t)(start_address >> 8U);
    tx_buffer[3] = (modbus_uint8_t)(start_address & 0xFFU);
    tx_buffer[4] = (modbus_uint8_t)(register_count >> 8U);
    tx_buffer[5] = (modbus_uint8_t)(register_count & 0xFFU);

    (void)modbus_append_crc(tx_buffer, 6U);

    modbus_send_frame(slave_address, tx_buffer, 8U);
}

static void modbus_send_write_single_ack(const modbus_uint8_t slave_address, const uint16_t address, const modbus_uint8_t * const p_value)
{
    modbus_uint8_t tx_buffer[8U];  /* address + func + reg_addr(2) + value(2) + CRC(2) */

    tx_buffer[0] = slave_address;
    tx_buffer[1] = MODBUS_FUNCTION_WRITE_SINGLE_REGISTER;
    tx_buffer[2] = (modbus_uint8_t)(address >> 8U);
    tx_buffer[3] = (modbus_uint8_t)(address & 0xFFU);
    tx_buffer[4] = p_value[0];
    tx_buffer[5] = p_value[1];

    (void)modbus_append_crc(tx_buffer, 6U);

    modbus_send_frame(slave_address, tx_buffer, 8U);
}

static uint16_t calculate_crc(const modbus_uint8_t * const p_frame, const uint16_t length)
{
    uint16_t crc = MODBUS_CRC_INITIAL;
    uint16_t byte_index;
    modbus_uint8_t bit_index;

    for (byte_index = 0U; byte_index < length; ++byte_index)
    {
        const uint16_t byte = (uint16_t)p_frame[byte_index];
        crc ^= byte;

        for (bit_index = 0U; bit_index < MODBUS_BITS_PER_BYTE; ++bit_index)
        {
            if ((crc & 0x0001U) != 0U)
            {
                /* cast: Shift and XOR use only the low 16 bits. */
                crc = (uint16_t)((crc >> 1U) ^ MODBUS_CRC_POLYNOMIAL);
            }
            else
            {
                crc = (uint16_t)(crc >> 1U);
            }
        }
    }

    return crc;
}

static modbus_bool_t modbus_validate_crc(const modbus_uint8_t * const p_frame, const uint16_t length)
{
    modbus_bool_t b_is_crc_valid = MODBUS_FALSE;

    if (length >= 3U)
    {
        /* cast: Length is at least three, including two CRC bytes. */
        const uint16_t crc = calculate_crc(p_frame, (uint16_t)(length - 2U));
        /* cast: Two unsigned bytes occupy exactly one 16-bit word. */
        const uint16_t receive_crc = (uint16_t)(((uint16_t)p_frame[length - 1U] << 8U) | (uint16_t)p_frame[length - 2U]);

        if (crc == receive_crc)
        {
            b_is_crc_valid = MODBUS_TRUE;
        }
    }

    return b_is_crc_valid;
}

void modbus_send_exception_response(const modbus_uint8_t slave_address, const modbus_uint8_t function_code, const modbus_uint8_t exception_code)
{
    modbus_uint8_t response[5];
    uint16_t length;
    response[0] = slave_address;
    response[1] = function_code | 0x80U;
    response[2] = exception_code;

    length = modbus_append_crc(response, 3U);

    modbus_send_frame(slave_address, response, length);
}

static uint16_t modbus_append_crc(modbus_uint8_t * const p_frame, const uint16_t length_without_crc)
{
    const uint16_t crc = calculate_crc(p_frame, length_without_crc);

    p_frame[length_without_crc] = (modbus_uint8_t)(crc & 0xFFU);
    p_frame[length_without_crc + 1U] = (modbus_uint8_t)((crc >> 8U) & 0xFFU);

    /* cast: Caller reserves both CRC bytes in the frame capacity. */
    return (uint16_t)(length_without_crc + 2U);
}
`;

const PARSER_SNAPSHOT_HELPERS = String.raw`static void snapshot_initialize(modbus_register_snapshot_t * const p_snapshot)
{
@INITIALIZE@
}

static void record_group_write(modbus_write_plan_t * const p_plan,
                               const uint16_t table_index,
                               const modbus_uint8_t * const p_after_value)
{
    switch (table_index)
    {
@SET_POINTER@
        default:
            /* @no_action Not a group validation member. */
        break;
    }
}
`;

const PARSER_ATOMIC = String.raw`@SNAPSHOT_TYPE@
static const register_table_entry_t * find_entry_at_address(
    const uint16_t address, uint16_t * const p_table_index, uint16_t * const p_cursor)
{
    uint16_t register_table_index;
    uint16_t remaining;
    const register_table_entry_t * p_found = (void *)0;

    register_table_index = *p_cursor;
    remaining = MODBUS_REGISTER_TABLE_COUNT;
    while (remaining != 0U)
    {
        --remaining;
        if (register_table_index >= MODBUS_REGISTER_TABLE_COUNT)
        {
            register_table_index = 0U;
        }
        if ((s_register_table_slave[register_table_index].access != ACCESS_INTERNAL) &&
            (s_register_table_slave[register_table_index].modbus_address == address))
        {
            *p_table_index = register_table_index;
            /* cast: The next index is at most the 16-bit table count. */
            *p_cursor = (uint16_t)(register_table_index + 1U);
            p_found = &s_register_table_slave[register_table_index];
            remaining = 0U;
        }
        ++register_table_index;
    }
    return p_found;
}

static uint16_t entry_register_count(const register_table_entry_t * const p_entry)
{
    /* cast: A 16-bit byte count divided by two still fits. */
    return (uint16_t)(p_entry->size / MODBUS_REGISTER_SIZE_BYTES);
}

static uint16_t read_big_endian_16(const modbus_uint8_t * const p_data)
{
    /* cast: Two unsigned bytes occupy exactly one 16-bit word. */
    return (uint16_t)(((uint16_t)p_data[0] << MODBUS_BITS_PER_BYTE) | (uint16_t)p_data[1]);
}

static uint32_t read_big_endian_32(const modbus_uint8_t * const p_data)
{
    const uint32_t high = (uint32_t)read_big_endian_16(p_data);
    const uint32_t low = (uint32_t)read_big_endian_16(&p_data[MODBUS_REGISTER_SIZE_BYTES]);

    return (high << (MODBUS_REGISTER_SIZE_BYTES * MODBUS_BITS_PER_BYTE)) | low;
}

static int16_t decode_uint16_entry(const register_table_entry_t * const p_entry,
                               const modbus_uint8_t * const p_data,
                               modbus_uint8_t * const p_after_value)
{
    uint16_t element_index = 0U;
    int16_t result = 0;
@if_uint16@    const uint16_t minimum_value = @min_uint16@;@end@
    const uint16_t maximum_value = @max_uint16@;

    while ((0 == result) && (element_index < p_entry->length))
    {
        const uint16_t value = read_big_endian_16(&p_data[element_index * MODBUS_REGISTER_SIZE_BYTES]);

        if (@if_uint16@(value < minimum_value) || @end@(value > maximum_value))
        {
            result = -1;
        }
        else
        {
            /* cast: Copy object bytes through an unsigned char pointer. */
            (void)memmove(&p_after_value[element_index * sizeof(value)],
                         (const modbus_uint8_t *)&value, sizeof(value));
        }
        ++element_index;
    }
    return result;
}

static int16_t decode_uint32_entry(const register_table_entry_t * const p_entry,
                               const modbus_uint8_t * const p_data,
                               modbus_uint8_t * const p_after_value)
{
    uint16_t element_index = 0U;
    int16_t result = 0;
@if_uint32@    const uint32_t minimum_value = @min_uint32@;@end@
    const uint32_t maximum_value = @max_uint32@;

    while ((0 == result) && (element_index < p_entry->length))
    {
        const uint32_t value = read_big_endian_32(&p_data[element_index * MODBUS_UINT32_SIZE_BYTES]);

        if (@if_uint32@(value < minimum_value) || @end@(value > maximum_value))
        {
            result = -1;
        }
        else
        {
            /* cast: Copy object bytes through an unsigned char pointer. */
            (void)memmove(&p_after_value[element_index * sizeof(value)],
                         (const modbus_uint8_t *)&value, sizeof(value));
        }
        ++element_index;
    }
    return result;
}

static int16_t decode_float_entry(const register_table_entry_t * const p_entry,
                              const modbus_uint8_t * const p_data,
                              modbus_uint8_t * const p_after_value)
{
    uint16_t element_index = 0U;
    int16_t result = 0;
    const modbus_float32_t minimum_float = @min_float@;
    const modbus_float32_t maximum_float = @max_float@;

    while ((0 == result) && (element_index < p_entry->length))
    {
        const uint32_t wire_bits = read_big_endian_32(&p_data[element_index * MODBUS_UINT32_SIZE_BYTES]);
        modbus_float32_t decoded;

        /* cast: Both objects have four bytes accessible as bytes. */
        /* cast: Read wire bits through a const unsigned char pointer. */
        (void)memmove((modbus_uint8_t *)&decoded, (const modbus_uint8_t *)&wire_bits, sizeof(decoded));
        if (!((decoded >= minimum_float) &&
              (decoded <= maximum_float)))
        {
            result = -1;
        }
        else
        {
            /* cast: Copy object bytes through an unsigned char pointer. */
            (void)memmove(&p_after_value[element_index * sizeof(decoded)],
                         (modbus_uint8_t *)&decoded, sizeof(decoded));
        }
        ++element_index;
    }
    return result;
}

static int16_t decode_string_entry(const register_table_entry_t * const p_entry,
                               const modbus_uint8_t * const p_data,
                               modbus_uint8_t * const p_after_value)
{
    int16_t result = 0;
    /* cast: Read only the bounded field through a character pointer. */
    if (MODBUS_FALSE == modbus_string_field_is_valid(
            (const char *)p_data, p_entry->size))
    {
        result = -1;
    }
    else
    {
        (void)memmove(p_after_value, p_data, p_entry->size);
    }
    return result;
}

static int16_t decode_entry_after_value(const register_table_entry_t * const p_entry,
                                    const modbus_uint8_t * const p_data,
                                    modbus_uint8_t * const p_after_value)
{
    int16_t result = 0;

    /* The generator assigns one min/max pair to all elements of each numeric entry. */
    switch (p_entry->type)
    {
        case REGISTER_TYPE_UINT16:
        case REGISTER_TYPE_UINT16_ARRAY:
            result = decode_uint16_entry(p_entry, p_data, p_after_value);
        break;

        case REGISTER_TYPE_UINT32:
        case REGISTER_TYPE_UINT32_ARRAY:
            result = decode_uint32_entry(p_entry, p_data, p_after_value);
        break;

        case REGISTER_TYPE_FLOAT:
        case REGISTER_TYPE_FLOAT_ARRAY:
            result = decode_float_entry(p_entry, p_data, p_after_value);
        break;

        case REGISTER_TYPE_STRING:
            result = decode_string_entry(p_entry, p_data, p_after_value);
        break;

        case REGISTER_TYPE_RESERVED:
            result = -1;
        break;

        default:
            result = -1;
        break;
    }
    return result;
}

static modbus_write_result_t normalize_user_write_result(
    const modbus_write_result_t result)
{
    modbus_write_result_t normalized;

    switch (result)
    {
        case MODBUS_WRITE_OK:
        case MODBUS_WRITE_ILLEGAL_ADDRESS:
        case MODBUS_WRITE_ILLEGAL_VALUE:
        case MODBUS_WRITE_DEVICE_FAILURE:
        case MODBUS_WRITE_DEVICE_BUSY:
            normalized = result;
        break;
        default:
            normalized = MODBUS_WRITE_DEVICE_FAILURE;
        break;
    }
    return normalized;
}

@LOAD_ENUM@
static modbus_write_result_t run_user_write_check(
    const uint16_t table_index,
    const register_table_entry_t * const p_entry,
    const modbus_uint8_t * const p_after_value)
{
@WRITE_CHECK_BODY@
}

typedef struct
{
    uint16_t start_address;
    uint16_t end_address;
    uint16_t first_index;
@SNAPSHOT_FIELD@
@GROUP_FLAGS@
} modbus_write_plan_t;

@SNAPSHOT_HELPERS@
/* Check the whole range before decoding or invoking value checks. */
static int16_t check_write_range(modbus_write_plan_t * const p_plan,
                             const uint16_t start_address,
                             const uint16_t register_count,
                             const modbus_uint8_t * const p_data)
{
    int16_t result = 0;
    uint16_t expected = start_address;
    uint16_t cursor = 0U;
    const uint32_t end_address_exclusive = (uint32_t)start_address + (uint32_t)register_count;

    if (((void *)0 == p_data) || (0U == register_count) ||
        (register_count > (MODBUS_MAXIMUM_DATA_LENGTH / MODBUS_REGISTER_SIZE_BYTES)))
    {
        result = MODBUS_EXCEPTION_ILLEGAL_DATA_VALUE;
    }
    else if (end_address_exclusive > 0x10000UL)
    {
        result = MODBUS_EXCEPTION_ILLEGAL_DATA_ADDRESS;
    }
    else
    {
        p_plan->start_address = start_address;
        /* cast: Only the exclusive endpoint 65536 maps to zero. */
        p_plan->end_address = (uint16_t)end_address_exclusive;
    }

    while ((0 == result) && (expected != p_plan->end_address))
    {
        uint16_t next_address = expected;
        uint16_t table_index;
        const register_table_entry_t * const p_entry = find_entry_at_address(expected, &table_index, &cursor);

        if (((void *)0 == p_entry) ||
            (REGISTER_TYPE_RESERVED == p_entry->type) ||
            (ACCESS_READ == p_entry->access) ||
            (ACCESS_INTERNAL == p_entry->access))
        {
            result = MODBUS_EXCEPTION_ILLEGAL_DATA_ADDRESS;
        }
        else
        {
            const uint16_t current_entry_register_count = entry_register_count(p_entry);

            if ((0U == current_entry_register_count) ||
                (((uint32_t)expected + current_entry_register_count) > end_address_exclusive))
            {
                result = MODBUS_EXCEPTION_ILLEGAL_DATA_ADDRESS;
            }
            else if (modbus_write_guard_entry_is_busy(table_index) != MODBUS_FALSE)
            {
                result = MODBUS_EXCEPTION_SLAVE_DEVICE_BUSY;
            }
            /* The const table maps to fixed RAM. Reject the whole range before
             * any callback or commit if even one destination is unavailable. */
            else if (modbus_register_bytes(p_entry) == (void *)0)
            {
                result = (int16_t)MODBUS_WRITE_DEVICE_FAILURE;
            }
            else
            {
                /* cast: Only the exclusive endpoint 65536 maps to zero. */
                next_address = (uint16_t)(expected + current_entry_register_count);
            }
        }

        if ((0 == result) && (expected == start_address))
        {
            p_plan->first_index = table_index;
        }
        expected = next_address;
    }
    return result;
}

/* Stage native bytes at the request offset. Only commit writes to register RAM. */
static int16_t prepare_write_values(@PLAN_QUALIFIER@modbus_write_plan_t * const p_plan,
                                const modbus_uint8_t * const p_data,
                                modbus_uint8_t * const p_buffer)
{
    int16_t result = 0;
    uint16_t cursor = p_plan->first_index;
    uint16_t expected = p_plan->start_address;

@SNAPSHOT_INIT@
@GROUP_INIT@
    while ((0 == result) && (expected != p_plan->end_address))
    {
        uint16_t table_index;
        /* cast: The checked payload spans at most 246 bytes. */
        const uint16_t offset = (uint16_t)((expected - p_plan->start_address) * MODBUS_REGISTER_SIZE_BYTES);
        modbus_uint8_t * const p_after_value = &p_buffer[offset];
        const register_table_entry_t * const p_entry = find_entry_at_address(expected, &table_index, &cursor);

        if (decode_entry_after_value(p_entry, &p_data[offset], p_after_value) != 0)
        {
            result = MODBUS_EXCEPTION_ILLEGAL_DATA_VALUE;
        }
        else
        {
            result = (int16_t)normalize_user_write_result(
                run_user_write_check(table_index, p_entry, p_after_value));
        }
        if (0 == result)
        {
@SNAPSHOT_SET@
            /* cast: Only the exclusive endpoint 65536 maps to zero. */
            expected = (uint16_t)(expected + entry_register_count(p_entry));
        }
    }
    return result;
}

static int16_t validate_write_groups(const modbus_write_plan_t * const p_plan)
{
@GROUP_VALIDATE@
    return result;
}

/**
 * @note Compare numeric storage byte for byte, including zero bytes.
 * Stop at the first difference to preserve changes such as signed zero.
 */
static modbus_bool_t is_same_binary_field(const modbus_uint8_t * const p_left,
                                const modbus_uint8_t * const p_right,
                                const uint16_t size)
{
    uint16_t byte_index = 0U;
    modbus_bool_t b_is_same = MODBUS_TRUE;

    while ((byte_index < size) && (b_is_same != MODBUS_FALSE))
    {
        if (p_left[byte_index] != p_right[byte_index])
        {
            b_is_same = MODBUS_FALSE;
        }
        ++byte_index;
    }
    return b_is_same;
}

/**
 * @pre All checks must pass before committing values at the same offsets.
 */
static void commit_write_values(const modbus_write_plan_t * const p_plan,
                                const modbus_uint8_t * const p_buffer)
{
    uint16_t expected = p_plan->start_address;
    uint16_t cursor = p_plan->first_index;
@persist_changed@

    while (expected != p_plan->end_address)
    {
        uint16_t table_index;
        /* cast: The checked payload spans at most 246 bytes. */
        const uint16_t offset = (uint16_t)((expected - p_plan->start_address) * MODBUS_REGISTER_SIZE_BYTES);
        const modbus_uint8_t * const p_after_value = &p_buffer[offset];
        modbus_bool_t b_is_same;
        const register_table_entry_t * const p_entry = find_entry_at_address(expected, &table_index, &cursor);
        modbus_uint8_t * const p_ram = modbus_register_bytes(p_entry);

        if (REGISTER_TYPE_STRING == p_entry->type)
        {
            /* cast: Read both bounded fields as character data. */
            b_is_same = is_same_string_field((const char *)p_ram, (const char *)p_after_value, p_entry->size);
        }
        else
        {
            b_is_same = is_same_binary_field(p_ram, p_after_value, p_entry->size);
        }
        if (MODBUS_FALSE == b_is_same)
        {
            (void)memmove(p_ram, p_after_value, p_entry->size);
@persist_compare@
        }
        /* cast: Only the exclusive endpoint 65536 maps to zero. */
        expected = (uint16_t)(expected + entry_register_count(p_entry));
    }
@persist_commit@
}

static int16_t write_multiple_modbus_registers(const uint16_t start_address,
                                     const uint16_t register_count,
                                     const modbus_uint8_t * const p_data)
{
    static modbus_uint8_t s_write_buffer[MODBUS_MAXIMUM_DATA_LENGTH];
    modbus_write_plan_t plan;
    int16_t result;

    result = check_write_range(&plan, start_address, register_count, p_data);
    if (0 == result)
    {
        result = prepare_write_values(&plan, p_data, s_write_buffer);
    }
    if (0 == result)
    {
        result = validate_write_groups(&plan);
    }
    if (0 == result)
    {
        commit_write_values(&plan, s_write_buffer);
    }
    return result;
}
`;

const ACCESS_SCALAR_H = String.raw`@BASE@ modbus_get_@NAME@(void);
int16_t modbus_set_@NAME@(const @BASE@ value);
@MASK_DECL@
@BASE@ modbus_get_@NAME@_minimum(void);
@BASE@ modbus_get_@NAME@_maximum(void);
@BASE@ modbus_get_@NAME@_default(void);
`;

const ACCESS_MASK_H = String.raw`int16_t modbus_set_@NAME@_masked(const @BASE@ mask, const @BASE@ value);`;

const ACCESS_SCALAR_C = String.raw`@BASE@ modbus_get_@NAME@(void)
{
    return s_modbus_ram_@POOL@[@SLOT@];
}
@SETTER@@BASE@ modbus_get_@NAME@_minimum(void)
{
    return s_modbus_minimum_@POOL@[@SLOT@];
}
@BASE@ modbus_get_@NAME@_maximum(void)
{
    return s_modbus_maximum_@POOL@[@SLOT@];
}
@BASE@ modbus_get_@NAME@_default(void)
{
    return s_modbus_default_@POOL@[@SLOT@];
}

`;

const ACCESS_SCALAR_SET = String.raw`int16_t modbus_set_@NAME@(const @BASE@ value)
{
    return @SET@(MODBUS_INDEX_@MACRO_NAME@, value);
}
`;

const ACCESS_SCALAR_SET_NOTIFY = String.raw`int16_t modbus_set_@NAME@(const @BASE@ value)
{
    const int16_t result = @SET@(MODBUS_INDEX_@MACRO_NAME@, value);
    if (result != 0)
    {
        modbus_register_update_notify_internal_set(MODBUS_INDEX_@MACRO_NAME@);
    }
    return result;
}
`;

const ACCESS_MASK_C = String.raw`int16_t modbus_set_@NAME@_masked(const @BASE@ mask, const @BASE@ value)
{
    @BASE@ current = modbus_get_@NAME@();
    /* cast: Discard complement bits above the register width. */
    current &= (@BASE@)(~mask);
    current |= (value & mask);
    return modbus_set_@NAME@(current);
}
`;

const ACCESS_SCALAR_CORE = String.raw`static int16_t @SET@(const uint16_t table_index, const @BASE@ value)
{
    const register_table_entry_t * const p_entry = &s_register_table_slave[table_index];
    const @BASE@ minimum_value = s_modbus_minimum_@POOL@[p_entry->value_index];
    const @BASE@ maximum_value = s_modbus_maximum_@POOL@[p_entry->value_index];
    const @BASE@ current = s_modbus_ram_@POOL@[p_entry->value_index];
    int16_t result;

    if (@INVALID@)
    {
        result = 0;
    }
    else
    {
        if (@CHANGED@)
        {
            s_modbus_ram_@POOL@[p_entry->value_index] = value;
@persist_scalar@
        }
        result = 1;
    }
    return result;
}
`;

const ACCESS_ARRAY_H = String.raw`@BASE@ modbus_get_@NAME@(const uint16_t index);
int16_t modbus_set_@NAME@(const uint16_t index, const @BASE@ value);
@BASE@ modbus_get_@NAME@_minimum(void);
@BASE@ modbus_get_@NAME@_maximum(void);
@BASE@ modbus_get_@NAME@_default(const uint16_t index);
`;

const ACCESS_ARRAY_C = String.raw`@BASE@ modbus_get_@NAME@(const uint16_t index)
{
    @BASE@ result = @ZERO@;

    if (index < @COUNT@U)
    {
        result = s_modbus_ram_@POOL@[@SLOT@ + index];
    }
    return result;
}
int16_t modbus_set_@NAME@(const uint16_t index, const @BASE@ value)
{
@BOUNDS@    int16_t result = 0;

    if (@VALID@)
    {
        @BASE@ * const p_ram = &s_modbus_ram_@POOL@[@SLOT@];
        const @BASE@ current = p_ram[index];

        if (@CHANGED@)
        {
            p_ram[index] = value;
@persist_array@
        }
@NOTIFY@        result = 1;
    }
    return result;
}
@BASE@ modbus_get_@NAME@_minimum(void)
{
    return s_modbus_minimum_@POOL@[@PARAM@];
}
@BASE@ modbus_get_@NAME@_maximum(void)
{
    return s_modbus_maximum_@POOL@[@PARAM@];
}
@BASE@ modbus_get_@NAME@_default(const uint16_t index)
{
    @BASE@ result = @ZERO@;

    if (index < @COUNT@U)
    {
        result = s_modbus_default_@POOL@[@PARAM@];
    }
    return result;
}
`;

const ACCESS_STRING_H = String.raw`#define MODBUS_@MACRO_NAME@_MAXIMUM_LENGTH  (@COUNT@U)
#define MODBUS_@MACRO_NAME@_BUFFER_SIZE (MODBUS_@MACRO_NAME@_MAXIMUM_LENGTH + 1U)
int16_t modbus_get_@NAME@_copy(char * const p_destination, const uint16_t destination_size);
int16_t modbus_set_@NAME@(const char * const p_value);
`;

const ACCESS_STRING_C = String.raw`int16_t modbus_get_@NAME@_copy(char * const p_destination, const uint16_t destination_size)
{
    const char * const p_source = &s_modbus_ram_@POOL@[@SLOT@];
    const uint16_t length = modbus_string_field_length(p_source, @COUNT@U);
    int16_t result = 0;

    if ((p_destination != (void *)0) && (destination_size > length))
    {
        if (length > 0U)
        {
            (void)memmove(p_destination, p_source, length);
        }
        p_destination[length] = '\0';
        result = 1;
    }
    return result;
}

int16_t modbus_set_@NAME@(const char * const p_value)
{
    char temporary[@COUNT@];
    char * const p_ram = &s_modbus_ram_@POOL@[@SLOT@];
    const uint16_t length = slave_string_length_limited(p_value, @COUNT_PLUS_ONE@U);
    int16_t result = 0;

    if (slave_is_valid_string_value(p_value, @COUNT@U) != MODBUS_FALSE)
    {
        (void)memset(temporary, 0, sizeof(temporary));
        if (length > 0U)
        {
            (void)memmove(temporary, p_value, length);
        }

        if (MODBUS_FALSE == is_same_string_field(p_ram, temporary, (uint16_t)sizeof(temporary)))
        {
            (void)memmove(p_ram, temporary, sizeof(temporary));
@persist_string@
        }
@NOTIFY@        result = 1;
    }
    return result;
}
`;
