/* C fragments ported from the Python generator at 327684e. Whitespace is part of the trace. */

const REGMAP_HEADER = String.raw`#ifndef MODBUS_REG_MAP_SLAVE_H
#define MODBUS_REG_MAP_SLAVE_H

#include <stdint.h>

/* Array length macros */
@LENGTH_DEFS@
/* NVM size and unused offset */
#define NVM_TOTAL_SIZE     (@NVM_SIZE@U)
#define NVM_OFFSET_UNUSED  (NVM_TOTAL_SIZE)

/* Maximum byte size of one NVM-backed register entry. */
#define NVM_MAX_ENTRY_SIZE_BYTES (@NVM_MAX_ENTRY_SIZE_BYTES@U)

#endif
`;

const STRING_LENGTH_DECL = String.raw`uint16_t modbus_string_field_length(const char *data,
                                    uint16_t field_size);
`;

const STRING_LENGTH_IMPL = String.raw`uint16_t modbus_string_field_length(const char *data,
                                    uint16_t field_size)
{
    uint16_t length = 0U;

    if (data != (void *)0)
    {
        while ((length < field_size) && (data[length] != '\0'))
        {
            ++length;
        }
    }
    return length;
}

`;

const REGMAP_INTERNAL_HEADER = String.raw`#ifndef MODBUS_REG_MAP_SLAVE_INTERNAL_H
#define MODBUS_REG_MAP_SLAVE_INTERNAL_H

/* Generated implementation only. Application code uses the public APIs. */
#include "modbus_reg_map_slave.h"

typedef enum {
    REG_TYPE_UINT16,
    REG_TYPE_UINT32,
    REG_TYPE_FLOAT,
    REG_TYPE_STRING,
    REG_TYPE_UINT16_ARRAY,
    REG_TYPE_UINT32_ARRAY,
    REG_TYPE_FLOAT_ARRAY,
    REG_TYPE_RESERVED
} reg_type_t;

typedef enum {
    ACCESS_READ,
    ACCESS_WRITE,
    ACCESS_READWRITE,
    ACCESS_INTERNAL
} access_mode_t;

/*
 * size (bytes) and length (elements) must both fit in uint16_t.
 * Before increasing array limits, review both fields, size calculations
 * and the Modbus transfer limits for a complete entry.
 */
typedef struct {
    uint16_t     modbus_addr;
    uint16_t     nvm_offset;
    uint16_t     size;
    uint16_t     value_index;
    reg_type_t   type;
    uint16_t     length;
    access_mode_t access;
} reg_table_entry_t;

#define MODBUS_REG_TABLE_COUNT (@REG_TABLE_COUNT@U)

@STORAGE@

extern const reg_table_entry_t g_reg_table_slave[MODBUS_REG_TABLE_COUNT];
extern const uint16_t g_reg_table_slave_size;

@STRING_LENGTH_DECL@int modbus_string_field_is_valid(const char *data,
                                 uint16_t field_size);

#endif
`;

const REGMAP_FOOTER = String.raw`const uint16_t g_reg_table_slave_size = (uint16_t)(sizeof(g_reg_table_slave) / sizeof(g_reg_table_slave[0]));


@STRING_LENGTH_IMPL@int modbus_string_field_is_valid(const char *data,
                                 uint16_t field_size)
{
    int valid = 0;

    if ((data != (void *)0) && (field_size != 0U))
    {
        uint16_t i = 0U;
        int found_nul = 0;

        valid = 1;
        while ((i < field_size) && (valid != 0))
        {
            unsigned char ch = (unsigned char)data[i];

            if (ch == 0U)
            {
                found_nul = 1;
            }
            else if ((found_nul != 0) || (ch < 0x20U) || (ch > 0x7EU))
            {
                valid = 0;
            }
            else
            {
                /* @no_action ASCII printable character. */
            }
            ++i;
        }
    }
    return valid;
}
`;

const ACCESS_HEADER_START = String.raw`#ifndef MODBUS_REG_ACCESS_SLAVE_H
#define MODBUS_REG_ACCESS_SLAVE_H

#include <stdint.h>

/* Access constants and function prototypes */`;

const ACCESS_SOURCE_START = String.raw`#include "modbus_reg_access_slave.h"
#include "modbus_reg_map_slave_internal.h"
#include "modbus_reg_idx_slave.h"
#include "modbus_reg_update_notify_slave.h"
#include "modbus_reg_nvm_slave.h"`;

const ACCESS_NVM_HELPER = String.raw`
/* Access function implementations */

static void write_nvm_if_used(uint16_t offset)
{
    if (offset != NVM_OFFSET_UNUSED)
    {
        modbus_reg_nvm_mark_dirty();
    }
}
`;

const ACCESS_STRING_HELPERS = String.raw`static uint16_t string_length_limited(const char *value, uint16_t max_size)
{
    uint16_t len = 0U;

    if (value == (void *)0)
    {
        len = max_size;
    }
    else
    {
        while ((len < max_size) && (value[len] != '\0'))
        {
            ++len;
        }
    }
    return len;
}

static int is_valid_string_value(const char *value, uint16_t max_chars)
{
    int valid = 0;

    if ((value != (void *)0) && (max_chars != 0U))
    {
        uint16_t i = 0U;
        unsigned char ch = (unsigned char)value[i];

        while ((i < max_chars) && (ch >= 0x20U) && (ch <= 0x7EU))
        {
            ++i;
            ch = (unsigned char)value[i];
        }
        if (ch == 0U)
        {
            valid = 1;
        }
    }
    return valid;
}

/* Compare the entire register field, including padding after any NUL. */
static int is_same_string_field(const char *lhs, const char *rhs, size_t field_size)
{
    size_t i;
    int same = 1;

    for (i = 0U; i < field_size; ++i)
    {
        if (lhs[i] != rhs[i])
        {
            same = 0;
        }
    }
    return same;
}
`;

const PARSER_HEADER = String.raw`/*
 * modbus_parser.h
 *
 *  Created on: 2025/05/22
 */

#ifndef MODBUSLAYER_MODBUS_PARSER_H_
#define MODBUSLAYER_MODBUS_PARSER_H_

#include <stdint.h>

#define MODBUS_EXCEPTION_SLAVE_DEVICE_BUSY  (0x06U)

extern void ModbusPort_RequestSend(const uint8_t *frame, uint16_t length);

/* Implement in handwritten code. Return nonzero to accept the address. */
uint8_t modbus_user_accept_slave_address(uint8_t address);

void modbus_send_exception_response(uint8_t slave_addr, uint8_t function_code, uint8_t exception_code);
void modbus_parse_and_reply(const uint8_t *rx_buf, uint16_t len);

#endif /* MODBUSLAYER_MODBUS_PARSER_H_ */
`;

const READ_WORDS = String.raw`            for (j = 0U; j < entry->length; ++j)
            {
                uint16_t v = g_mb_ram_uint16[entry->value_index + j];
                tx_buf[used] = (uint8_t)(v >> 8);
                ++used;
                tx_buf[used] = (uint8_t)(v & 0xFFU);
                ++used;
            }`;

const PARSER_SOURCE = String.raw`#include "modbus_parser.h"
@ENUM_INCLUDE@
#include "modbus_reg_map_slave_internal.h"
#include "modbus_reg_idx_slave.h"
#include "modbus_reg_update_notify_slave.h"
#include "modbus_reg_nvm_slave.h"
#include "modbus_reg_write_guard_slave.h"
#include <string.h>

/* Function Codes */
#define MODBUS_FUNC_READ_HOLDING_REGS      (0x03U)
#define MODBUS_FUNC_WRITE_SINGLE_REG       (0x06U)
#define MODBUS_FUNC_DIAGNOSTICS            (0x08U)
#define MODBUS_FUNC_WRITE_MULTIPLE_REGS    (0x10U)

/* Exception Codes */
#define MODBUS_EXC_ILLEGAL_FUNCTION        (0x01U)
#define MODBUS_EXC_ILLEGAL_DATA_ADDRESS    (0x02U)
#define MODBUS_EXC_ILLEGAL_DATA_VALUE      (0x03U)

/* Protocol Constants */
#define MODBUS_MIN_FRAME_LENGTH            (8U)  /* addr + func + data + CRC */
#define MODBUS_MAX_FRAME_LENGTH            (256U)
#define MODBUS_WRITE_MULTI_HEADER_LENGTH   (7U)  /* 7 = addr(1) + func(1) + start(2) + count(2) + byte count(1) */
#define MODBUS_WRITE_MULTI_MAX_REGS        (${MAX_WRITE_REGISTERS}U)

#define MODBUS_REG_SIZE_BYTES    (${REGISTER_BYTES}U)
#define MODBUS_MAX_DATA_LENGTH   (MODBUS_WRITE_MULTI_MAX_REGS * MODBUS_REG_SIZE_BYTES)

#define FLOAT_EPSILON (1.0e-6f)

static int check_range_float(float val, float min, float max);
static int check_range_uint16(uint16_t val, uint16_t min, uint16_t max);
static int check_range_uint32(uint32_t val, uint32_t min, uint32_t max);


static void modbus_send_write_single_ack(uint8_t slave_addr, uint16_t addr, const uint8_t *value);

static int is_float_equal(float a, float b);

static void modbus_send_frame(uint8_t slave_addr, const uint8_t *frame, uint16_t length);

static void modbus_send_echo_response(uint8_t slave_addr, const uint8_t *rx_buf, uint16_t len);
static void modbus_send_write_multi_ack(uint8_t slave_addr, uint16_t start_addr, uint16_t num_regs);
static int handle_modbus_multi_write(uint16_t start_addr, uint16_t num_regs, const uint8_t *data);
static int modbus_validate_crc(const uint8_t* frame, uint16_t length);

static uint16_t modbus_append_crc(uint8_t* frame, uint16_t len_without_crc);
int handle_modbus_read(uint8_t slave_addr, uint16_t start_addr, uint16_t num_regs);

static const reg_table_entry_t *find_read_entry_at_address(uint16_t address,
                                                         uint16_t end_addr,
                                                         uint16_t *cursor);

int is_float_equal(float a, float b)
{
    float diff = a - b;
    return (diff < FLOAT_EPSILON) && (diff > -FLOAT_EPSILON);
}

static const reg_table_entry_t *find_read_entry_at_address(uint16_t address,
                                                         uint16_t end_addr,
                                                         uint16_t *cursor)
{
    uint16_t i;
    uint16_t remaining;
    uint16_t total_regs;
    const reg_table_entry_t *entry;
    const reg_table_entry_t *found = (void *)0;

    i = *cursor;
    remaining = g_reg_table_slave_size;
    while (remaining != 0U)
    {
        --remaining;
        if (i >= g_reg_table_slave_size)
        {
            i = 0U;
        }
        entry = &g_reg_table_slave[i];
        ++i;
        if ((entry->access == ACCESS_INTERNAL) ||
            (entry->access == ACCESS_WRITE) ||
            (entry->modbus_addr != address))
        {
            continue;
        }
        total_regs = (uint16_t)(entry->size / MODBUS_REG_SIZE_BYTES);
        if ((total_regs != 0U) &&
            ((uint16_t)(address + total_regs) <= end_addr))
        {
            *cursor = i;
            found = entry;
            remaining = 0U;
        }
    }
    return found;
}

static void modbus_send_frame(uint8_t slave_addr, const uint8_t *frame, uint16_t length)
{
    /* Broadcast requests (address 0) are applied without any response:
       no slave may answer a broadcast frame on a shared bus. */
    if (slave_addr != 0U)
    {
        ModbusPort_RequestSend(frame, length);
    }
}

static int append_read_entry(const reg_table_entry_t *entry, uint8_t *tx_buf, uint16_t *position)
{
    int result = 0;
    uint16_t used = *position;
    uint16_t j;
    const unsigned char *src;

    switch (entry->type)
    {
        case REG_TYPE_UINT16:
        case REG_TYPE_UINT16_ARRAY:
@READ_WORDS@
            break;

        case REG_TYPE_UINT32:
        case REG_TYPE_UINT32_ARRAY:
        case REG_TYPE_FLOAT:
        case REG_TYPE_FLOAT_ARRAY:
            src = modbus_reg_bytes(entry);
            if (src == (void *)0)
            {
                result = -1;
            }
            else
            {
                /* Send the stored bits of each 32-bit value, most significant byte first. */
                for (j = 0U; j < entry->length; ++j)
                {
                    uint32_t v;
                    (void)memcpy((unsigned char *)&v, &src[j * 4U], sizeof(v));
                    tx_buf[used] = (uint8_t)(v >> 24);
                    ++used;
                    tx_buf[used] = (uint8_t)((v >> 16) & 0xFFU);
                    ++used;
                    tx_buf[used] = (uint8_t)((v >> 8) & 0xFFU);
                    ++used;
                    tx_buf[used] = (uint8_t)(v & 0xFFU);
                    ++used;
                }
            }
            break;

        case REG_TYPE_STRING:
            src = modbus_reg_bytes(entry);
            if (src == (void *)0)
            {
                result = -1;
            }
            else
            {
                for (j = 0U; j < entry->length; j = (uint16_t)(j + 2U))
                {
                    tx_buf[used] = src[j];
                    ++used;
                    tx_buf[used] = src[j + 1U];
                    ++used;
                }
            }
            break;

        case REG_TYPE_RESERVED:
            for (j = 0U; j < entry->length; ++j)
            {
                tx_buf[used] = 0x00U;
                ++used;
                tx_buf[used] = 0x00U;
                ++used;
            }
            break;

        default:
            result = -1;
            break;
    }
    if (result == 0)
    {
        *position = used;
    }
    return result;
}

int handle_modbus_read(uint8_t slave_addr, uint16_t start_addr, uint16_t num_regs)
{
    uint16_t end_addr;
    uint16_t expected;
    uint16_t cursor;
    uint16_t first_index;
    uint8_t tx_buf[256];
    uint16_t used = 0U;
    int result = 0;

    const reg_table_entry_t *entry;

    end_addr = (uint16_t)(start_addr + num_regs);

    /* Validate the entire range before reading any RAM values. */
    cursor = 0U;
    first_index = 0U;
    expected = start_addr;
    while ((result == 0) && (expected != end_addr))
    {
        entry = find_read_entry_at_address(expected, end_addr, &cursor);
        if (entry == (void *)0)
        {
            result = -1;
        }
        else
        {
            if (expected == start_addr)
            {
                first_index = (uint16_t)(cursor - 1U);
            }
            expected = (uint16_t)(expected + (entry->size / MODBUS_REG_SIZE_BYTES));
        }
    }

    if (result == 0)
    {
        tx_buf[used] = slave_addr;
        ++used;
        tx_buf[used] = 0x03;
        ++used;
        tx_buf[used] = (uint8_t)(num_regs * 2U);
        ++used;

        cursor = first_index;
        expected = start_addr;
    }
    while ((result == 0) && (expected != end_addr))
    {
        entry = find_read_entry_at_address(expected, end_addr, &cursor);
        if (entry == (void *)0)
        {
            result = -1;
        }
        else
        {
            result = append_read_entry(entry, tx_buf, &used);
            expected = (uint16_t)(expected + (entry->size / MODBUS_REG_SIZE_BYTES));
        }
    }

    if (result == 0)
    {
        uint16_t frame_len;

        frame_len = modbus_append_crc(tx_buf, used);
        modbus_send_frame(slave_addr, tx_buf, frame_len);
    }
    return result;
}

static void process_read_request(uint8_t slave_addr, const uint8_t *rx_buf, uint16_t len)
{
    if (len == MODBUS_MIN_FRAME_LENGTH)
    {
        uint16_t start_addr = (uint16_t)(((uint16_t)rx_buf[2] << 8U) | rx_buf[3]);
        uint16_t num_regs = (uint16_t)(((uint16_t)rx_buf[4] << 8U) | (uint16_t)rx_buf[5]);

        if ((num_regs < 1U) || (num_regs > ${MAX_READ_REGISTERS}U))
        {
            modbus_send_exception_response(slave_addr, MODBUS_FUNC_READ_HOLDING_REGS, MODBUS_EXC_ILLEGAL_DATA_VALUE);
        }
        else
        {
            int status = handle_modbus_read(slave_addr, start_addr, num_regs);

            if (status != 0)
            {
                modbus_send_exception_response(slave_addr, MODBUS_FUNC_READ_HOLDING_REGS, MODBUS_EXC_ILLEGAL_DATA_ADDRESS);
            }
        }
    }
    else
    {
        modbus_send_exception_response(slave_addr, MODBUS_FUNC_READ_HOLDING_REGS, MODBUS_EXC_ILLEGAL_DATA_VALUE);
    }
}

static void process_single_write_request(uint8_t slave_addr, const uint8_t *rx_buf, uint16_t len)
{
    if (len == MODBUS_MIN_FRAME_LENGTH)
    {
        uint16_t start_addr = (uint16_t)(((uint16_t)rx_buf[2] << 8U) | rx_buf[3]);

        const uint8_t *data = &rx_buf[4];
        int status = handle_modbus_multi_write(start_addr, 1U, data);

        if (status == 0)
        {
            modbus_send_write_single_ack(slave_addr, start_addr, data);
            modbus_reg_update_notify_master_write(start_addr, 1U);
        }
        else
        {
            modbus_send_exception_response(slave_addr, MODBUS_FUNC_WRITE_SINGLE_REG, (uint8_t)status);
        }
    }
    else
    {
        modbus_send_exception_response(slave_addr, MODBUS_FUNC_WRITE_SINGLE_REG, MODBUS_EXC_ILLEGAL_DATA_VALUE);
    }
}

static void process_multi_write_request(uint8_t slave_addr, const uint8_t *rx_buf, uint16_t len)
{
    if (len >= (MODBUS_WRITE_MULTI_HEADER_LENGTH + 2U)) /* 7 + CRC */
    {
        uint16_t start_addr = (uint16_t)(((uint16_t)rx_buf[2] << 8U) | (uint16_t)rx_buf[3]);
        uint16_t num_regs = (uint16_t)(((uint16_t)rx_buf[4] << 8U) | (uint16_t)rx_buf[5]);

        if ((num_regs > 0U) &&
            (num_regs <= MODBUS_WRITE_MULTI_MAX_REGS) &&
            (rx_buf[6] == (uint8_t)(num_regs * MODBUS_REG_SIZE_BYTES)) &&
            (len == (uint16_t)(MODBUS_WRITE_MULTI_HEADER_LENGTH +
                              (num_regs * MODBUS_REG_SIZE_BYTES) + 2U)))
        {
            const uint8_t *data = &rx_buf[7];
            int status = handle_modbus_multi_write(start_addr, num_regs, data);

            if (status == 0)
            {
                modbus_send_write_multi_ack(slave_addr, start_addr, num_regs);
                modbus_reg_update_notify_master_write(start_addr, num_regs);
            }
            else
            {
                modbus_send_exception_response(slave_addr, MODBUS_FUNC_WRITE_MULTIPLE_REGS, (uint8_t)status);
            }
        }
        else
        {
            modbus_send_exception_response(slave_addr, MODBUS_FUNC_WRITE_MULTIPLE_REGS, MODBUS_EXC_ILLEGAL_DATA_VALUE);
        }
    }
    else
    {
        modbus_send_exception_response(slave_addr, MODBUS_FUNC_WRITE_MULTIPLE_REGS, MODBUS_EXC_ILLEGAL_DATA_VALUE);
    }
}

void modbus_parse_and_reply(const uint8_t *rx_buf, uint16_t len)
{
    uint8_t slave_addr = 0U;
    uint8_t function = 0U;
    int valid_frame = 0;

    if ((rx_buf != (void *)0) && (len >= MODBUS_MIN_FRAME_LENGTH) &&
        (len <= MODBUS_MAX_FRAME_LENGTH))
    {
        if (modbus_user_accept_slave_address(rx_buf[0]) != 0U)
        {
            if (modbus_validate_crc(rx_buf, len) != 0)
            {
                slave_addr = rx_buf[0];
                function   = rx_buf[1];
                valid_frame = 1;
            }
        }
        /* A frame whose CRC does not match is discarded without a
           response: Modbus over Serial Line forbids replying to it. */
    }

    if (valid_frame != 0)
    {
        switch (function)
        {
            case MODBUS_FUNC_READ_HOLDING_REGS:  /* 0x03: Read Holding Registers */
                process_read_request(slave_addr, rx_buf, len);
                break;

            case MODBUS_FUNC_WRITE_SINGLE_REG:  /* 0x06: Preset Single Register */
                process_single_write_request(slave_addr, rx_buf, len);
                break;

            case MODBUS_FUNC_DIAGNOSTICS:  /* 0x08: Diagnostics (Sub Function 0) */
                if ((len >= MODBUS_MIN_FRAME_LENGTH) &&
                    (rx_buf[2] == 0x00U) && (rx_buf[3] == 0x00U))
                {
                    modbus_send_echo_response(slave_addr, rx_buf, len);
                }
                else
                {
                    modbus_send_exception_response(slave_addr, function, MODBUS_EXC_ILLEGAL_FUNCTION);
                }
                break;

            case MODBUS_FUNC_WRITE_MULTIPLE_REGS:  /* 0x10: Write Multiple Registers */
                process_multi_write_request(slave_addr, rx_buf, len);
                break;

            default:
                modbus_send_exception_response(slave_addr, function, MODBUS_EXC_ILLEGAL_FUNCTION);
                break;
        }
    }
}

void modbus_send_echo_response(uint8_t slave_addr, const uint8_t *rx_buf, uint16_t len)
{
    uint8_t frame[256];
    int is_valid = 1;

    if ((rx_buf == (void *)0) || (len < MODBUS_MIN_FRAME_LENGTH))
    {
        is_valid = 0;
    }
    else if (len > (uint16_t)sizeof(frame))
    {
        is_valid = 0;
    }
    else
    {
        /* @no_action Valid frame length: keep is_valid set. */
    }

    if (is_valid != 0)
    {
        uint16_t i;
        uint16_t frame_len;

        frame[0] = slave_addr;

        for (i = 1U; i < (uint16_t)(len - 2U); ++i)
        {
            frame[i] = rx_buf[i];
        }

        frame_len = modbus_append_crc(frame, (uint16_t)(len - 2U));

        modbus_send_frame(slave_addr, frame, frame_len);
    }
}

int check_range_float(float val, float min, float max)
{
    return ((val >= min) && (val <= max)) ? 1 : 0;
}

int check_range_uint16(uint16_t val, uint16_t min, uint16_t max)
{
    return ((val >= min) && (val <= max)) ? 1 : 0;
}

int check_range_uint32(uint32_t val, uint32_t min, uint32_t max)
{
    return ((val >= min) && (val <= max)) ? 1 : 0;
}

@ATOMIC@void modbus_send_write_multi_ack(uint8_t slave_addr, uint16_t start_addr, uint16_t num_regs)
{
    uint8_t tx_buf[8U];  /* addr + func + addr(2) + count(2) + CRC(2) */

    tx_buf[0] = slave_addr;
    tx_buf[1] = MODBUS_FUNC_WRITE_MULTIPLE_REGS;
    tx_buf[2] = (uint8_t)(start_addr >> 8U);
    tx_buf[3] = (uint8_t)(start_addr & 0xFFU);
    tx_buf[4] = (uint8_t)(num_regs >> 8U);
    tx_buf[5] = (uint8_t)(num_regs & 0xFFU);

    (void)modbus_append_crc(tx_buf, 6U);

    modbus_send_frame(slave_addr, tx_buf, 8U);
}

void modbus_send_write_single_ack(uint8_t slave_addr, uint16_t addr, const uint8_t *value)
{
    uint8_t tx_buf[8U];  /* addr + func + reg_addr(2) + value(2) + CRC(2) */

    tx_buf[0] = slave_addr;
    tx_buf[1] = MODBUS_FUNC_WRITE_SINGLE_REG;
    tx_buf[2] = (uint8_t)(addr >> 8U);
    tx_buf[3] = (uint8_t)(addr & 0xFFU);
    tx_buf[4] = value[0];
    tx_buf[5] = value[1];

    (void)modbus_append_crc(tx_buf, 6U);

    modbus_send_frame(slave_addr, tx_buf, 8U);
}

static uint16_t calculate_crc(const uint8_t *frame, uint16_t length)
{
    uint16_t crc = 0xFFFFU;
    uint16_t i;
    uint8_t j;

    for (i = 0U; i < length; ++i)
    {
        uint16_t byte;

        byte = (uint16_t)frame[i];
        crc ^= byte;

        for (j = 0U; j < 8U; ++j)
        {
            if ((crc & 0x0001U) != 0U)
            {
                crc = (uint16_t)((crc >> 1U) ^ 0xA001U);
            }
            else
            {
                crc = (uint16_t)(crc >> 1U);
            }
        }
    }

    return crc;
}

int modbus_validate_crc(const uint8_t* frame, uint16_t length)
{
    int result = 0;

    if (length >= 3U)
    {
        uint16_t crc;
        uint16_t recv_crc;

        crc = calculate_crc(frame, (uint16_t)(length - 2U));
        recv_crc = (uint16_t)(((uint16_t)frame[length - 1U] << 8U) | (uint16_t)frame[length - 2U]);

        if (crc == recv_crc)
        {
            result = 1;
        }
    }

    return result;
}

void modbus_send_exception_response(uint8_t slave_addr, uint8_t function_code, uint8_t exception_code)
{
    uint8_t response[5];
    uint16_t len;
    response[0] = slave_addr;
    response[1] = function_code | 0x80U;
    response[2] = exception_code;

    len = modbus_append_crc(response, 3U);

    modbus_send_frame(slave_addr, response, len);
}

uint16_t modbus_append_crc(uint8_t* frame, uint16_t len_without_crc)
{
    uint16_t crc = calculate_crc(frame, len_without_crc);

    frame[len_without_crc]     = (uint8_t)(crc & 0xFFU);
    frame[len_without_crc + 1U] = (uint8_t)((crc >> 8U) & 0xFFU);

    return (uint16_t)(len_without_crc + 2U);
}
`;

const PARSER_SNAPSHOT_HELPERS = String.raw`static void snapshot_initialize(modbus_reg_snapshot_t *snapshot)
{
@INITIALIZE@
}

static void snapshot_set_after_pointer(modbus_reg_snapshot_t *snapshot,
                                       uint16_t table_index,
                                       const unsigned char *after_value)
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
static const reg_table_entry_t *find_entry_at_address(
    uint16_t address, uint16_t *table_index, uint16_t *cursor)
{
    uint16_t i;
    uint16_t remaining;
    const reg_table_entry_t *found = (void *)0;

    i = *cursor;
    remaining = g_reg_table_slave_size;
    while (remaining != 0U)
    {
        --remaining;
        if (i >= g_reg_table_slave_size)
        {
            i = 0U;
        }
        if ((g_reg_table_slave[i].access != ACCESS_INTERNAL) &&
            (g_reg_table_slave[i].modbus_addr == address))
        {
            *table_index = i;
            *cursor = (uint16_t)(i + 1U);
            found = &g_reg_table_slave[i];
            remaining = 0U;
        }
        ++i;
    }
    return found;
}

static uint16_t entry_register_count(const reg_table_entry_t *entry)
{
    return (uint16_t)(entry->size / MODBUS_REG_SIZE_BYTES);
}

static int decode_entry_after_value(const reg_table_entry_t *entry,
                                    const uint8_t *data,
                                    uint8_t *after_value)
{
    uint16_t i = 0U;
    int result = 0;

    /* The generator assigns one min/max pair to all elements of each numeric entry. */
    switch (entry->type)
    {
        case REG_TYPE_UINT16:
        case REG_TYPE_UINT16_ARRAY:
        {
@if_uint16@            uint16_t min16;@end@
            uint16_t max16;

@if_uint16@            min16 = @min_uint16@;@end@
            max16 = @max_uint16@;
            while ((result == 0) && (i < entry->length))
            {
                uint16_t value16;

                value16 = (uint16_t)(((uint16_t)data[i * 2U] << 8U) |
                                     (uint16_t)data[(i * 2U) + 1U]);
                if (@if_uint16@(value16 < min16) || @end@(value16 > max16))
                {
                    result = -1;
                }
                else
                {
                    (void)memcpy(&after_value[i * sizeof(value16)],
                                 (unsigned char *)&value16, sizeof(value16));
                }
                ++i;
            }
            break;
        }

        case REG_TYPE_UINT32:
        case REG_TYPE_UINT32_ARRAY:
        {
@if_uint32@            uint32_t min32;@end@
            uint32_t max32;

@if_uint32@            min32 = @min_uint32@;@end@
            max32 = @max_uint32@;
            while ((result == 0) && (i < entry->length))
            {
                uint32_t value32;

                value32 = ((uint32_t)data[i * 4U] << 24U) |
                          ((uint32_t)data[(i * 4U) + 1U] << 16U) |
                          ((uint32_t)data[(i * 4U) + 2U] << 8U) |
                          (uint32_t)data[(i * 4U) + 3U];
                if (@if_uint32@(value32 < min32) || @end@(value32 > max32))
                {
                    result = -1;
                }
                else
                {
                    (void)memcpy(&after_value[i * sizeof(value32)],
                                 (unsigned char *)&value32, sizeof(value32));
                }
                ++i;
            }
            break;
        }

        case REG_TYPE_FLOAT:
        case REG_TYPE_FLOAT_ARRAY:
        {
            float min_float;
            float max_float;

            min_float = @min_float@;
            max_float = @max_float@;
            while ((result == 0) && (i < entry->length))
            {
                uint32_t wire_bits;
                float decoded;

                wire_bits = ((uint32_t)data[i * 4U] << 24U) |
                            ((uint32_t)data[(i * 4U) + 1U] << 16U) |
                            ((uint32_t)data[(i * 4U) + 2U] << 8U) |
                            (uint32_t)data[(i * 4U) + 3U];
                (void)memcpy((unsigned char *)&decoded, (unsigned char *)&wire_bits, sizeof(decoded));
                if (!((decoded >= min_float) &&
                      (decoded <= max_float)))
                {
                    result = -1;
                }
                else
                {
                    (void)memcpy(&after_value[i * sizeof(decoded)],
                                 (unsigned char *)&decoded, sizeof(decoded));
                }
                ++i;
            }
            break;
        }

        case REG_TYPE_STRING:
            if (modbus_string_field_is_valid(
                    (const char *)data, entry->size) == 0)
            {
                result = -1;
            }
            else
            {
                (void)memcpy(after_value, data, entry->size);
            }
            break;

        default:
            result = -1;
            break;
    }
    return result;
}

static modbus_write_result_t normalize_user_write_result(
    modbus_write_result_t result)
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
    uint16_t table_index,
    const reg_table_entry_t *entry,
    const unsigned char *after_value)
{
@WRITE_CHECK_BODY@
}

@SNAPSHOT_HELPERS@
struct modbus_write_plan
{
    uint16_t start_addr;
    uint16_t end_addr;
    uint16_t first_index;
@SNAPSHOT_FIELD@
@GROUP_FLAGS@
};

/* Check the whole range before decoding or invoking value checks. */
static int check_write_range(struct modbus_write_plan *plan,
                             uint16_t start_addr,
                             uint16_t num_regs,
                             const uint8_t *data)
{
    int result = 0;
    uint16_t expected = start_addr;
    uint16_t cursor = 0U;
    uint32_t end_addr32 = (uint32_t)start_addr + (uint32_t)num_regs;

    if ((data == (void *)0) || (num_regs == 0U) ||
        (num_regs > (MODBUS_MAX_DATA_LENGTH / MODBUS_REG_SIZE_BYTES)))
    {
        result = MODBUS_EXC_ILLEGAL_DATA_VALUE;
    }
    else if (end_addr32 > 0x10000UL)
    {
        result = MODBUS_EXC_ILLEGAL_DATA_ADDRESS;
    }
    else
    {
        plan->start_addr = start_addr;
        plan->end_addr = (uint16_t)end_addr32;
    }

    while ((result == 0) && (expected != plan->end_addr))
    {
        uint16_t next_addr = expected;
        uint16_t table_index;
        const reg_table_entry_t *entry;

        entry = find_entry_at_address(expected, &table_index, &cursor);
        if ((entry == (void *)0) ||
            (entry->type == REG_TYPE_RESERVED) ||
            (entry->access == ACCESS_READ) ||
            (entry->access == ACCESS_INTERNAL))
        {
            result = MODBUS_EXC_ILLEGAL_DATA_ADDRESS;
        }
        else
        {
            uint16_t entry_regs = entry_register_count(entry);

            if ((entry_regs == 0U) ||
                (((uint32_t)expected + entry_regs) > end_addr32))
            {
                result = MODBUS_EXC_ILLEGAL_DATA_ADDRESS;
            }
            else if (modbus_write_guard_entry_is_busy(table_index) != MB_FALSE)
            {
                result = MODBUS_EXCEPTION_SLAVE_DEVICE_BUSY;
            }
            /* The const table maps to fixed RAM. Reject the whole range before
             * any callback or commit if even one destination is unavailable. */
            else if (modbus_reg_bytes(entry) == (void *)0)
            {
                result = (int)MODBUS_WRITE_DEVICE_FAILURE;
            }
            else
            {
                next_addr = (uint16_t)(expected + entry_regs);
            }
        }

        if ((result == 0) && (expected == start_addr))
        {
            plan->first_index = table_index;
        }
        expected = next_addr;
    }
    return result;
}

/* Stage native bytes at the request offset. Only commit writes to register RAM. */
static int prepare_write_values(@PLAN_QUALIFIER@struct modbus_write_plan *plan,
                                const uint8_t *data,
                                uint8_t *scratch)
{
    int result = 0;
    uint16_t cursor = plan->first_index;
    uint16_t expected = plan->start_addr;

@SNAPSHOT_INIT@
@GROUP_INIT@
    while ((result == 0) && (expected != plan->end_addr))
    {
        uint16_t table_index;
        const reg_table_entry_t *entry;
        uint16_t offset = (uint16_t)((expected - plan->start_addr) * MODBUS_REG_SIZE_BYTES);
        uint8_t *after_value = &scratch[offset];

        entry = find_entry_at_address(expected, &table_index, &cursor);
        if (decode_entry_after_value(entry, &data[offset], after_value) != 0)
        {
            result = MODBUS_EXC_ILLEGAL_DATA_VALUE;
        }
        else
        {
            result = (int)normalize_user_write_result(
                run_user_write_check(table_index, entry, after_value));
        }
        if (result == 0)
        {
@SNAPSHOT_SET@
@GROUP_MEMBERS@
            expected = (uint16_t)(expected + entry_register_count(entry));
        }
    }
    return result;
}

static int validate_write_groups(const struct modbus_write_plan *plan)
{
    int result = 0;

@GROUP_VALIDATE@
    return result;
}

/* Use the same offsets only after all checks have passed. */
static void commit_write_values(const struct modbus_write_plan *plan,
                                const uint8_t *scratch)
{
    uint16_t expected = plan->start_addr;
    uint16_t cursor = plan->first_index;
    uint8_t nvm_changed = 0U;

    while (expected != plan->end_addr)
    {
        uint16_t table_index;
        const reg_table_entry_t *entry;
        uint16_t offset = (uint16_t)((expected - plan->start_addr) * MODBUS_REG_SIZE_BYTES);
        const uint8_t *after_value = &scratch[offset];
        unsigned char *ram;

        entry = find_entry_at_address(expected, &table_index, &cursor);
        ram = modbus_reg_bytes(entry);
        if (memcmp(ram, after_value, entry->size) != 0)
        {
            (void)memcpy(ram, after_value, entry->size);
            if (entry->nvm_offset != NVM_OFFSET_UNUSED)
            {
                nvm_changed = 1U;
            }
        }
        expected = (uint16_t)(expected + entry_register_count(entry));
    }
    if (nvm_changed != 0U)
    {
        modbus_reg_nvm_mark_dirty();
    }
}

static int handle_modbus_multi_write(uint16_t start_addr,
                                     uint16_t num_regs,
                                     const uint8_t *data)
{
    static uint8_t s_write_scratch[MODBUS_MAX_DATA_LENGTH];
    struct modbus_write_plan plan;
    int result;

    result = check_write_range(&plan, start_addr, num_regs, data);
    if (result == 0)
    {
        result = prepare_write_values(&plan, data, s_write_scratch);
    }
    if (result == 0)
    {
        result = validate_write_groups(&plan);
    }
    if (result == 0)
    {
        commit_write_values(&plan, s_write_scratch);
    }
    return result;
}
`;

const ACCESS_SCALAR_H = String.raw`@BASE@ get_@NAME@(void);
int set_@NAME@(@BASE@ value);
@MASK_DECL@
@BASE@ get_@NAME@_min(void);
@BASE@ get_@NAME@_max(void);
@BASE@ get_@NAME@_default(void);
`;

const ACCESS_MASK_H = String.raw`int set_@NAME@_masked(@BASE@ mask, @BASE@ value);`;

const ACCESS_SCALAR_C = String.raw`@BASE@ get_@NAME@(void)
{
    return g_mb_ram_@POOL@[@SLOT@];
}
@SETTER@@BASE@ get_@NAME@_min(void)
{
    return g_mb_min_@POOL@[@SLOT@];
}
@BASE@ get_@NAME@_max(void)
{
    return g_mb_max_@POOL@[@SLOT@];
}
@BASE@ get_@NAME@_default(void)
{
    return g_mb_default_@POOL@[@SLOT@];
}

`;

const ACCESS_SCALAR_SET = String.raw`int set_@NAME@(@BASE@ value)
{
    return @SET@(MODBUS_IDX_@NAME@, value);
}
`;

const ACCESS_SCALAR_SET_NOTIFY = String.raw`int set_@NAME@(@BASE@ value)
{
    int result;

    result = @SET@(MODBUS_IDX_@NAME@, value);
    if (result != 0)
    {
        modbus_reg_update_notify_internal_set(MODBUS_IDX_@NAME@);
    }
    return result;
}
`;

const ACCESS_MASK_C = String.raw`int set_@NAME@_masked(@BASE@ mask, @BASE@ value)
{
    @BASE@ current = get_@NAME@();
    current &= (@BASE@)(~mask);
    current |= (value & mask);
    return set_@NAME@(current);
}
`;

const ACCESS_SCALAR_CORE = String.raw`static int @SET@(uint16_t table_index, @BASE@ value)
{
    const reg_table_entry_t *entry;
    @BASE@ min_value;
    @BASE@ max_value;
    @BASE@ current;
    int result;

    entry = &g_reg_table_slave[table_index];
    min_value = g_mb_min_@POOL@[entry->value_index];
    max_value = g_mb_max_@POOL@[entry->value_index];
    current = g_mb_ram_@POOL@[entry->value_index];

    if ((value < min_value) || (value > max_value))
    {
        result = 0;
    }
    else
    {
        if (value != current)
        {
            g_mb_ram_@POOL@[entry->value_index] = value;
            write_nvm_if_used(entry->nvm_offset);
        }
        result = 1;
    }
    return result;
}
`;

const ACCESS_ARRAY_H = String.raw`@BASE@ get_@NAME@(uint16_t index);
int set_@NAME@(uint16_t index, @BASE@ value);
@BASE@ get_@NAME@_min(void);
@BASE@ get_@NAME@_max(void);
@BASE@ get_@NAME@_default(uint16_t index);
`;

const ACCESS_ARRAY_C = String.raw`@BASE@ get_@NAME@(uint16_t index)
{
    @BASE@ result = (@BASE@)0;

    if (index < @COUNT@U)
    {
        result = g_mb_ram_@POOL@[@SLOT@ + index];
    }
    return result;
}
int set_@NAME@(uint16_t index, @BASE@ value)
{
    const @BASE@ min = g_mb_min_@POOL@[@SLOT@];
    const @BASE@ max = g_mb_max_@POOL@[@SLOT@];
    int result = 0;

    if ((index < @COUNT@U) && !((value < min) || (value > max)))
    {
        @BASE@ * const ram = &g_mb_ram_@POOL@[@SLOT@];
        const @BASE@ current = ram[index];

        if (value != current)
        {
            ram[index] = value;
            if (g_reg_table_slave[MODBUS_IDX_@NAME@].nvm_offset != NVM_OFFSET_UNUSED)
            {
                const uint16_t nvm_offset = (uint16_t)(g_reg_table_slave[MODBUS_IDX_@NAME@].nvm_offset +
                                                        (uint16_t)(index * sizeof(@BASE@)));
                write_nvm_if_used(nvm_offset);
            }
        }
@NOTIFY@        result = 1;
    }
    return result;
}
@BASE@ get_@NAME@_min(void)
{
    return g_mb_min_@POOL@[@SLOT@];
}
@BASE@ get_@NAME@_max(void)
{
    return g_mb_max_@POOL@[@SLOT@];
}
@BASE@ get_@NAME@_default(uint16_t index)
{
    @BASE@ result = (@BASE@)0;

    if (index < @COUNT@U)
    {
        result = g_mb_default_@POOL@[@SLOT@ + index];
    }
    return result;
}
`;

const ACCESS_STRING_H = String.raw`#define MODBUS_@NAME@_MAX_LENGTH  (@COUNT@U)
#define MODBUS_@NAME@_BUFFER_SIZE (MODBUS_@NAME@_MAX_LENGTH + 1U)
int get_@NAME@_copy(char *dst, uint16_t dst_size);
int set_@NAME@(const char *value);
`;

const ACCESS_STRING_C = String.raw`int get_@NAME@_copy(char *dst, uint16_t dst_size)
{
    const char *src = &g_mb_ram_@POOL@[@SLOT@];
    const uint16_t len = modbus_string_field_length(src, @COUNT@U);
    int result = 0;

    if ((dst != (void *)0) && (dst_size > len))
    {
        (void)memcpy(dst, src, len);
        dst[len] = '\0';
        result = 1;
    }
    return result;
}

int set_@NAME@(const char *value)
{
    char temp[@COUNT@];
    char * const ram = &g_mb_ram_@POOL@[@SLOT@];
    const uint16_t len = string_length_limited(value, @COUNT_PLUS_ONE@U);
    int result = 0;

    if (is_valid_string_value(value, @COUNT@U) != 0)
    {
        (void)memset(temp, 0, sizeof(temp));
        (void)memcpy(temp, value, len);

        if (is_same_string_field(ram, temp, sizeof(temp)) == 0)
        {
            (void)memcpy(ram, temp, sizeof(temp));
            write_nvm_if_used(g_reg_table_slave[MODBUS_IDX_@NAME@].nvm_offset);
        }
@NOTIFY@        result = 1;
    }
    return result;
}
`;
