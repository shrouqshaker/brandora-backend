import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import {
  attributes,
  MAX_OPTION_BYTES,
  optionDefaults,
  productOptions,
  UNSPECIFIED_OPTION_VALUE,
  unspecifiedDefaults,
  variantOptions,
  withUnspecified,
} from '../../src/products/product-validation';
import {
  CreateProductDto,
  UpdateProductDto,
} from '../../src/products/dto/product.dto';
import {
  CreateVariantDto,
  UpdateVariantDto,
} from '../../src/variants/dto/variant.dto';
import { CategoryDto } from '../../src/categories/dto/category.dto';
import { ProductsService } from '../../src/products/products.service';
import { ProductAccessService } from '../../src/products/product-access.service';
import { PrismaService } from '../../src/prisma/prisma.service';
import { ErrorCode } from '../../src/common/errors/error-code';
import { AppHttpException } from '../../src/common/errors/app-http.exception';

describe('Product/Variant dynamic option policy', () => {
  it.each(['Binding', 'Capacity', 'Finish', 'Custom option'])(
    'accepts arbitrary business option %s',
    (key) => {
      const definitions = productOptions({ [key]: [' First ', 'Second'] });
      expect(variantOptions({ [` ${key} `]: ' First ' }, definitions)).toEqual({
        [key]: 'First',
      });
    },
  );
  it('trims consistently without folding case or mutating input', () => {
    const input = { ' Mode ': ['a', ' A '] };
    expect(productOptions(input)).toEqual({ Mode: ['a', 'A'] });
    expect(input).toEqual({ ' Mode ': ['a', ' A '] });
    expect(() =>
      variantOptions({ mode: 'a' }, productOptions(input)),
    ).toThrow();
  });
  it('handles special JSON keys as data without prototype pollution', () => {
    const options = productOptions(
      JSON.parse('{"__proto__":["safe"],"constructor":["value"]}'),
    );
    expect(
      variantOptions(
        JSON.parse('{"constructor":"value","__proto__":"safe"}'),
        options,
      ),
    ).toEqual(JSON.parse('{"__proto__":"safe","constructor":"value"}'));
    expect(({} as Record<string, unknown>).safe).toBeUndefined();
  });
  it('supports one empty combination for simple products', () => {
    expect(variantOptions({}, productOptions({}))).toEqual({});
  });
  it.each([
    null,
    [],
    '',
    4,
    true,
    { Mode: [] },
    { ' ': ['x'] },
    { Mode: [''] },
    { Mode: [null] },
    { Mode: ['a', ' a '] },
    { Mode: ['a'], ' Mode ': ['b'] },
    { Mode: Array.from({ length: 51 }, (_, i) => `${i}`) },
    Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`K${i}`, ['v']])),
  ])('rejects malformed product options %#', (input) => {
    expect(() => productOptions(input)).toThrow(AppHttpException);
  });
  const definitions = productOptions({
    Binding: ['Hard', 'Soft'],
    Edition: ['First'],
  });
  it.each([
    undefined,
    null,
    [],
    'text',
    {},
    { Binding: 'Hard' },
    { Binding: 'Other', Edition: 'First' },
    { Binding: 1, Edition: 'First' },
    { Binding: 'Hard', Edition: 'First', Unknown: 'x' },
    { Binding: 'Hard', ' Binding ': 'Soft', Edition: 'First' },
  ])('rejects invalid selections %#', (input) => {
    expect(() => variantOptions(input, definitions)).toThrow();
  });
  it('bounds multibyte and escaped maximum selections below index limits', () => {
    const huge = Object.fromEntries(
      Array.from({ length: 10 }, (_, i) => [`Option${i}`, ['界'.repeat(100)]]),
    );
    expect(() => productOptions(huge)).toThrow();
    const bounded = productOptions({
      Mode: ['\\'.repeat(100), '界'.repeat(100)],
    });
    expect(
      Buffer.byteLength(
        JSON.stringify(variantOptions({ Mode: '界'.repeat(100) }, bounded)),
      ),
    ).toBeLessThanOrEqual(MAX_OPTION_BYTES);
    expect(() =>
      variantOptions({ Binding: 'x'.repeat(2000) }, definitions),
    ).toThrow();
  });
  it.each([
    null,
    [],
    'value',
    1,
    {
      deep: {
        deep: {
          deep: {
            deep: {
              deep: {
                deep: { deep: { deep: { deep: { deep: { deep: {} } } } } },
              },
            },
          },
        },
      },
    },
    { huge: 'x'.repeat(16384) },
  ])('rejects invalid or oversized attributes %#', (input) => {
    expect(() => attributes(input)).toThrow();
  });
  it('accepts nested JSON attributes and rejects non-JSON service input', () => {
    expect(attributes({ data: [1, true, null, { note: 'ok' }] })).toEqual({
      data: [1, true, null, { note: 'ok' }],
    });
    expect(() => attributes({ bad: undefined })).toThrow();
    expect(() => attributes({ bad: Infinity })).toThrow();
  });
});

describe('Options added to a product that already has variants', () => {
  const current = productOptions({ Size: ['M', 'L'] });
  const proposed = productOptions({
    Size: ['M', 'L'],
    Color: ['Black', 'White'],
  });
  it('fills only the new option and allows the unspecified value in it', () => {
    const defaults = unspecifiedDefaults(current, proposed);
    expect({ ...defaults }).toEqual({ Color: UNSPECIFIED_OPTION_VALUE });
    const options = withUnspecified(proposed, defaults);
    expect({ ...options }).toEqual({
      Size: ['M', 'L'],
      Color: ['Black', 'White', UNSPECIFIED_OPTION_VALUE],
    });
    expect({ ...variantOptions({ Size: 'M', ...defaults }, options) }).toEqual({
      Size: 'M',
      Color: UNSPECIFIED_OPTION_VALUE,
    });
  });
  it('changes nothing when no option is new', () => {
    const defaults = unspecifiedDefaults(proposed, proposed);
    expect({ ...defaults }).toEqual({});
    expect({ ...withUnspecified(proposed, defaults) }).toEqual({ ...proposed });
  });
  it('accepts a chosen value from the new option', () => {
    expect({
      ...optionDefaults({ ' Color ': ' Black ' }, current, proposed),
    }).toEqual({ Color: 'Black' });
  });
  it.each([null, [], { Size: 'M' }, { Fabric: 'x' }, { Color: 'Pink' }])(
    'rejects invalid chosen values %#',
    (value) => {
      expect(() => optionDefaults(value, current, proposed)).toThrow();
    },
  );
});

describe('New DTO boundaries', () => {
  const errors = (type: new () => object, data: object) =>
    validateSync(plainToInstance(type, data), {
      whitelist: true,
      forbidNonWhitelisted: true,
    });
  it.each([
    {},
    { name: null },
    { name: ' ' },
    { name: 'x'.repeat(201) },
    { name: 'ok', stockQuantity: 4 },
    { name: 'ok', externalKey: 123 },
    { name: 'ok', basePrice: 2 },
    { name: 'ok', basePrice: '-1' },
    { name: 'ok', basePrice: '10000000000' },
    { name: 'ok', basePrice: '1.001' },
    { name: 'ok', isActive: null },
    { name: 'ok', categoryId: 'invalid' },
  ])('rejects invalid product body %#', (body) => {
    expect(errors(CreateProductDto, body).length).toBeGreaterThan(0);
  });
  it('accepts bounded decimal strings, nullable price/category and partial patches', () => {
    expect(
      errors(CreateProductDto, {
        name: ' Item ',
        basePrice: '9999999999.99',
        categoryId: null,
      }),
    ).toEqual([]);
    expect(
      errors(UpdateProductDto, { description: null, basePrice: null }),
    ).toEqual([]);
    expect(errors(CategoryDto, { name: ' Trim ' })).toEqual([]);
  });
  it.each([
    ['  Manual-001  ', 'Manual-001'],
    ['CaseSensitive', 'CaseSensitive'],
    ['', null],
    ['   ', null],
    [null, null],
    ['x'.repeat(200), 'x'.repeat(200)],
  ])(
    'normalizes the import identity %j to %j on create and patch',
    (input, expected) => {
      const create = plainToInstance(CreateProductDto, {
        name: 'Manual',
        externalKey: input,
      });
      const patch = plainToInstance(UpdateProductDto, { externalKey: input });
      expect(validateSync(create)).toEqual([]);
      expect(validateSync(patch)).toEqual([]);
      expect(create.externalKey).toBe(expected);
      expect(patch.externalKey).toBe(expected);
    },
  );
  it.each([42, true, [], {}, 'x'.repeat(201)])(
    'rejects an invalid externalKey %j on both writes',
    (externalKey) => {
      expect(
        errors(CreateProductDto, { name: 'Manual', externalKey }).length,
      ).toBeGreaterThan(0);
      expect(errors(UpdateProductDto, { externalKey }).length).toBeGreaterThan(
        0,
      );
    },
  );
  it.each([
    { sku: ' ' },
    { sku: 'x'.repeat(201) },
    { stockQuantity: 0 },
    { trackInventory: true },
    { isActive: true },
    { unitPrice: 1 },
    { unitPrice: '-1' },
  ])('rejects forbidden variant fields / values %#', (body) => {
    expect(
      errors(CreateVariantDto, { optionValues: {}, ...body }).length,
    ).toBeGreaterThan(0);
  });
  it('supports nullable sku and inherited price', () => {
    expect(errors(UpdateVariantDto, { sku: null, unitPrice: null })).toEqual(
      [],
    );
  });
  it.each([true, false])('accepts variant lifecycle flag %s', (isActive) => {
    expect(errors(UpdateVariantDto, { isActive })).toEqual([]);
  });
  it.each([null, 'true', 1])(
    'rejects invalid variant lifecycle flag %s',
    (isActive) => {
      expect(errors(UpdateVariantDto, { isActive }).length).toBeGreaterThan(0);
    },
  );
});

describe('Atomic simple-product creation', () => {
  it('runs both writes inside the same transaction and propagates a variant-write failure', async () => {
    const variantFailure = new Error('variant write failed');
    const tx = {
      business: { findUnique: jest.fn().mockResolvedValue({ id: 'business' }) },
      product: { create: jest.fn().mockResolvedValue({ id: 'product' }) },
      productVariant: { create: jest.fn().mockRejectedValue(variantFailure) },
    };
    const prisma = {
      $transaction: jest.fn(
        async (work: (value: unknown) => Promise<unknown>) => work(tx),
      ),
    };
    const access = new ProductAccessService(prisma as unknown as PrismaService);
    const service = new ProductsService(
      prisma as unknown as PrismaService,
      access,
    );
    await expect(service.create('business', { name: 'Simple' })).rejects.toBe(
      variantFailure,
    );
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(tx.productVariant.create).toHaveBeenCalledWith({
      data: { businessId: 'business', productId: 'product' },
    });
  });
  it('returns a business-not-found error before creating any product', async () => {
    const tx = {
      business: { findUnique: jest.fn().mockResolvedValue(null) },
      product: { create: jest.fn() },
    };
    const prisma = {
      $transaction: jest.fn(
        async (work: (value: unknown) => Promise<unknown>) => work(tx),
      ),
    };
    const service = new ProductsService(
      prisma as unknown as PrismaService,
      new ProductAccessService(prisma as unknown as PrismaService),
    );
    await expect(
      service.create('missing', { name: 'Simple' }),
    ).rejects.toMatchObject({ code: ErrorCode.BUSINESS_NOT_FOUND });
    expect(tx.product.create).not.toHaveBeenCalled();
  });
});
