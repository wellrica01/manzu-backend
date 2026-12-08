const z = require('zod');

// Allowed enums for forms, units, and strengths
// Constants
const MedicationForms = [
  "TABLET",   "CAPSULE",   "CAPLET", 
  "SYRUP",   "INJECTION",   "CREAM", 
  "OINTMENT",   "GEL",   "SUSPENSION", 
  "POWDER",   "SUPPOSITORY",   "EYE_DROP", 
  "EAR_DROP",   "DROPS",   "NASAL_SPRAY", 
  "INHALER",   "PATCH",   "LOZENGE", 
  "EFFERVESCENT",   "GRANULES",   "SOLUTION", 
  "ORODISPERSIBLE_FILM",   "INFUSION",   "LYOPHILIZED_POWDER", 
  "NEBULIZER_SOLUTION",   "EYE_OINTMENT",   "EAR_SPRAY", 
  "LOTION",   "PASTE",   "FOAM", 
  "MOUTHWASH",   "IMPLANT",   "MICROSPHERES"
];


const PackSizeUnits = [
  'TABLET','CAPSULE','ML','VIAL','AMPOULE','SACHET','PATCH','BOTTLE','TUBE','BLISTER'
];

const StrengthUnits = ['MG','ML','G','MCG','IU','NG','MMOL','PERCENT'];

const paginationSchema = z.object({
  page: z.preprocess(
    (val) => parseInt(val ?? '1', 10), // fallback to '1' if undefined/null
    z.number().int().positive()
  ),
  limit: z.preprocess(
    (val) => parseInt(val ?? '10', 10),
    z.number().int().positive().max(100)
  ),
});

const editPharmacySchema = z.object({
  name: z.string().min(1, 'Pharmacy name required'),
  address: z.string().min(1, 'Address required'),
  lga: z.string().min(1, 'LGA required'),
  state: z.string().min(1, 'State required'),
  phone: z.string().regex(/^\+?\d{10,15}$/, 'Invalid phone number'),
  licenseNumber: z.string().min(1, 'License number required'),
  status: z.enum(['PENDING', 'VERIFIED', 'SUSPENDED', 'REJECTED', 'CLOSED']),
  logoUrl: z.string().url('Invalid URL').optional().or(z.literal('')).transform((val) => (val === '' ? undefined : val)),
  isActive: z.boolean(),
  pharmacyType: z.enum(['COMMUNITY', 'HOSPITAL', 'SPECIALTY', 'PMV']).optional(),
  ward: z.string().optional(),
  operatingHours: z
  .array(
    z.object({
      dayOfWeek: z.enum([
        'SUNDAY',
        'MONDAY',
        'TUESDAY',
        'WEDNESDAY',
        'THURSDAY',
        'FRIDAY',
        'SATURDAY'
      ]),
      openTime: z.string().regex(/^([01]\d|2[0-3]):([0-5]\d)$/, 'Invalid time format (HH:mm)'),
      closeTime: z.string().regex(/^([01]\d|2[0-3]):([0-5]\d)$/, 'Invalid time format (HH:mm)'),
    })
  )
  .optional(),
  deliveryAvailability: z.boolean().optional(),
}).merge(paginationSchema);




// ------------------ CREATE MEDICATION SCHEMA ------------------


const ingredientObject = z.object({
    id: z.number().int().positive().optional(),
    activeSubstanceId: z.number().int().positive().optional(),
    strengthValue: z.number().positive().optional(),
    strengthUnit: z.enum(StrengthUnits).optional(),
    perUnitValue: z.number().positive().optional(),
    perUnitType: z.enum(PackSizeUnits).optional(),
  }).refine(data => {
    if (!data.id) {  // For new ingredients
      if (!data.activeSubstanceId) return false;
      if (!data.strengthValue) return false;
      if (data.strengthValue && !data.strengthUnit) return false;
      if (data.perUnitValue && !data.perUnitType) return false;
    }
    return true;
  }, { message: "Invalid ingredient data" });


const createMedicationSchema = z.object({
  brandName: z.string().min(1, 'Brand name required'),
  brandDescription: z.string().optional(),

  // Either manufacturerId (existing) OR manufacturerName (new) must be provided
  manufacturerId: z.number().int().positive().optional(),
  manufacturerName: z.string().min(1).optional(),
  manufacturerCountry: z.string().optional(),
  manufacturerContact: z.string().optional(),

  form: z.enum(MedicationForms).optional(),

  pharmacopeia: z.enum(['USP', 'BP', 'IP', 'OTHER']).nullable().optional(),

  packSizeExpression: z.string().optional(),
  packSizeQuantity: z.number().int().optional(),
  packSizeUnit: z.enum(PackSizeUnits).optional(),

  nafdacCode: z.string().min(1, 'NAFDAC code required'),
  prescriptionRequired: z.boolean().default(false),
  imageUrl: z.string().url('Invalid URL').optional().or(z.literal('')),

  ingredients: z.array(ingredientObject).min(1, 'At least one ingredient required'),
});

// ------------------ UPDATE MEDICATION SCHEMA ------------------
const updateMedicationSchema = createMedicationSchema.partial().extend({
  ingredients: z.array(
    z.object({
      activeSubstanceId: z.number().int().positive().optional(),
      strengthValue: z.number().positive().optional(),
      strengthUnit: z.enum(StrengthUnits).optional(),
      perUnitValue: z.number().positive().optional(),
      perUnitType: z.enum(PackSizeUnits).optional(),
      id: z.number().int().positive().optional(),
      _action: z.enum(['CREATE', 'UPDATE', 'DELETE']).optional()
    }).refine(data => {
      if (data.strengthValue && !data.strengthUnit) return false;
      if (data.perUnitValue && !data.perUnitType) return false;
      return true;
    }, { message: "Units are required when values are provided" })
    .refine(data => {
      if ((!data.id && (!data._action || data._action === 'CREATE')) && !data.activeSubstanceId) {
        return false;
      }
      return true;
    }, { message: "activeSubstanceId is required for new ingredients" })
  ).optional()
});


// Fixed filter schema to match service parameters
const medicationFilterSchema = z.object({
  brandName: z.string().optional(), // Fixed parameter name
  activeSubstance: z.string().optional(), // Added missing parameter
  prescriptionRequired: z
  .enum(['true','false'])
  .optional()
  .transform(val => (val === undefined ? undefined : val === 'true')),
  pharmacyId: z.string().regex(/^\d+$/).optional().transform(Number),
  manufacturerId: z.string().regex(/^\d+$/).optional().transform(Number), // Added
  form: z.enum([
    'TABLET','CAPSULE','CAPLET','SYRUP','INJECTION','CREAM','OINTMENT','GEL',
    'SUSPENSION','POWDER','SUPPOSITORY','EYE_DROP','EAR_DROP','DROPS',
    'NASAL_SPRAY','INHALER','PATCH','LOZENGE','EFFERVESCENT'
  ]).optional(),
  nafdacStatus: z.enum(['VALID','EXPIRED','PENDING','SUSPENDED']).optional()
}).merge(paginationSchema);


const prescriptionFilterSchema = z.object({
  status: z.enum(['PENDING', 'VERIFIED', 'REJECTED', 'EXPIRED']).optional(),
  userIdentifier: z.string().optional(),
}).merge(paginationSchema);

const orderFilterSchema = z.object({
  status: z.enum(['CART', 'PENDING', 'PENDING_PRESCRIPTION', 'CONFIRMED', 'PROCESSING', 'SHIPPED', 'DELIVERED', 'READY_FOR_PICKUP', 'CANCELLED', 'COMPLETED']).optional(),
  userIdentifier: z.string().optional(),
}).merge(paginationSchema);


const adminUserFilterSchema = z.object({
  role: z.enum(['ADMIN', 'SUPER_ADMIN', 'SUPPORT']).optional(),
  email: z.string().optional(),
  pharmacyId: z.string().regex(/^\d+$/).optional().transform(json => Number(json)),
}).merge(paginationSchema);

const pharmacyUserFilterSchema = z.object({
  role: z.enum(['MANAGER', 'PHARMACIST', 'ADMIN', 'STAFF', 'OWNER', 'TECHNICIAN']).optional(),
  email: z.string().optional(),
  pharmacyId: z.string().regex(/^\d+$/).optional().transform(Number),
}).merge(paginationSchema);


const registerSchema = z.object({
  pharmacy: z.object({
    name: z.string().min(3).max(255),
    licenseNumber: z.string().min(5).max(50),
    phone: z.string().regex(/^(\+234|0)[789]\d{9}$/, 'Invalid Nigerian phone number'),
    address: z.string().min(10).max(500),
    state: z.string().min(2).max(100),
    lga: z.string().min(2).max(100),
    latitude: z.number()
      .min(4, 'Latitude must be within Nigeria (4°N to 14°N)')
      .max(14, 'Latitude must be within Nigeria (4°N to 14°N)'),
    
    longitude: z.number()
      .min(3, 'Longitude must be within Nigeria (3°E to 15°E)')
      .max(15, 'Longitude must be within Nigeria (3°E to 15°E)'),
    locationAccuracy: z.number().int().positive().optional(), // meters
    logoUrl: z.string().url().optional().nullable(),
    pharmacyType: z.enum(['COMMUNITY', 'HOSPITAL', 'SPECIALTY', 'PMV']).optional(),
    operatingHours: z
  .array(
    z.object({
      dayOfWeek: z.enum([
        'SUNDAY',
        'MONDAY',
        'TUESDAY',
        'WEDNESDAY',
        'THURSDAY',
        'FRIDAY',
        'SATURDAY'
      ]),
      openTime: z.string().regex(/^([01]\d|2[0-3]):([0-5]\d)$/, 'Invalid time format (HH:mm)'),
      closeTime: z.string().regex(/^([01]\d|2[0-3]):([0-5]\d)$/, 'Invalid time format (HH:mm)'),
    })
  )
  .optional(),
    deliveryAvailability: z.boolean().optional(),
  }),
  user: z.object({
    name: z.string().min(2).max(100),
    email: z.string().email(),
    pin: z.string()
      .length(6, 'PIN must be exactly 6 digits')
      .regex(/^\d{6}$/, 'PIN must contain only numbers'),
  }),
});


// A device label is cosmetic (shown in "Your devices"). It must never fail a login or
// a session refresh, so over-long values are trimmed to the UserDevice.deviceInfo
// VarChar(120) limit instead of rejected.
const deviceInfoField = z.string().transform((v) => v.trim().slice(0, 120)).optional();

const loginSchema = z.object({
  email: z.string().email('Invalid email'),
  pin: z.string()
    .length(6, 'PIN must be exactly 6 digits')
    .regex(/^\d{6}$/, 'PIN must contain only numbers'),
  // P-16 C4: optional device signature. If present, the route verifies
  // it against UserDevice.publicKey before loginUser runs. PIN is still
  // required — "PIN + device", not "signature only".
  signature: z.string().min(1).max(4096).optional(),
  nonce: z.string().min(1).max(128).optional(),
  // Issue 7: human-readable device label from expo-device. Optional so old
  // clients (and the device-less PIN-only flow) keep working. Capped at 120
  // to match UserDevice.deviceInfo VarChar(120); the route trims further.
    // Trimmed to UserDevice.deviceInfo VarChar(120), never rejected.
  deviceInfo: deviceInfoField,
});


// Managers may only create/assign these roles (MANAGER/OWNER/ADMIN are not delegable).
const ASSIGNABLE_STAFF_ROLES = ['PHARMACIST', 'STAFF', 'TECHNICIAN'];

const addUserSchema = z.object({
  name: z.string().min(1, 'User name required'),
  email: z.string().email('Invalid email'),
  pin: z.string()
  .length(6, 'PIN must be exactly 6 digits')
  .regex(/^\d{6}$/, 'PIN must contain only numbers'),
  role: z.enum(ASSIGNABLE_STAFF_ROLES, 'Role must be PHARMACIST, STAFF or TECHNICIAN'),
});


const editUserSchema = z.object({
  name: z.string().min(1, 'User name required'),
  email: z.string().email('Invalid email'),
  pin: z.string()
  .length(6, 'PIN must be exactly 6 digits')
  .regex(/^\d{6}$/, 'PIN must contain only numbers').optional(),
  role: z.enum(ASSIGNABLE_STAFF_ROLES, 'Role must be PHARMACIST, STAFF or TECHNICIAN').optional(),
});


// --- P-06: invite flow (Doc 2 section 5.2) ---

const acceptInviteSchema = z.object({
  email: z.string().email('Invalid email'),
  code: z.string()
    .length(8, 'Invite code must be exactly 8 characters')
    .regex(/^[A-HJ-NP-Z2-9]+$/, 'Invite code must use only valid characters'),
  pin: z.string()
    .length(6, 'PIN must be exactly 6 digits')
    .regex(/^\d{6}$/, 'PIN must contain only numbers'),
  deviceId: z.string().max(64).optional(),
  deviceInfo: deviceInfoField,
});


const inviteUserSchema = z.object({});

/**
 * P-06b: create an INVITED pharmacy user and issue the first invite code.
 * No PIN: the invitee sets it at POST /auth/invite/accept (Doc 2 §5.2).
 * Role is one of the assignable staff roles, same as addUserSchema.
 */
const createInviteUserSchema = z.object({
  name: z.string().min(1, 'User name required'),
  email: z.string().email('Invalid email'),
  role: z.enum(ASSIGNABLE_STAFF_ROLES, 'Role must be PHARMACIST, STAFF or TECHNICIAN'),
});

const pinResetSchema = z.object({});

// --- P-06: PharmacySetting patch ---

const settingsPatchSchema = z.object({
  requireDeviceApproval: z.boolean().optional(),
  staffOpeningHoursOnly: z.boolean().optional(),
  lockAfterSeconds: z.number().int().min(0).max(300).optional(),
  discountCapPct: z.number().min(0).max(100).optional(),
  voidWindowMinutes: z.number().int().min(0).max(60).optional(),
  adjustThresholdUnits: z.number().int().min(0).max(1000000).optional(),
  adjustApprovalUnits: z.number().int().min(0).max(1000000).optional(),
  priceChangeCapPct: z.number().int().min(5).max(100).optional(),
  refundLimitKobo: z.number().int().min(0).optional(),
  bankHoldHours: z.number().int().min(0).max(168).optional(),
  dailyDigest: z.boolean().optional(),
});
const editProfileSchema = z.object({
  user: z.object({
    name: z.string().min(1, 'Name is required'),
    email: z.string().email('Invalid email address'),
  }),
  pharmacy: z.object({
    name: z.string().min(1, 'Pharmacy name is required'),
    address: z.string().min(1, 'Address is required'),
    lga: z.string().min(1, 'LGA is required'),
    state: z.string().min(1, 'State is required'),
    ward: z.string().optional(),
    phone: z.string().min(10, 'Phone number is required'),
    licenseNumber: z.string().min(1, 'License number is required'),
    logoUrl: z.string().url().optional().or(z.literal('')),
    latitude: z.number().or(z.string()).optional(),
    longitude: z.number().or(z.string()).optional(),
    deliveryAvailability: z.boolean().optional(),
  }),
});


const adminRegisterSchema = z.object({
  name: z.string().min(1, 'Name required'),
  email: z.string().email('Invalid email'),
  password: z.string().min(8, 'Password must be at least 8 characters'),
});

const adminLoginSchema = z.object({
  email: z.string().email('Invalid email'),
  password: z.string().min(1, 'Password required'),
});


// --- GENERIC NAMES ---

const GenericNameSchema = z.object({
  name: z.string().min(1, "Name is required"),
  description: z.string().optional(),
});

const GenericNameUpdateSchema = GenericNameSchema.partial();



// ACTIVE SUBSTANCE
const ActiveSubstanceSchema = z.object({
  name: z.string().min(1, "Active substance name is required"),
  description: z.string().optional(),
  atcCode: z.string().optional(), // optional link to ATC
  parentId: z.number().int().positive().optional(), // if substances are hierarchical
});

const ActiveSubstanceUpdateSchema = ActiveSubstanceSchema.partial();

// --- MEDICATION INGREDIENTS ---
const MedicationIngredientSchema = z.object({
  substanceId: z.number().int().positive(),
  strengthValue: z.number().optional(),
  strengthUnit: z.string().optional(),  // You might want to restrict to enum values
  perUnitValue: z.number().optional(),
  perUnitType: z.string().optional(),   // Same here, can be tied to PackSizeUnit enum
});

const MedicationIngredientUpdateSchema = MedicationIngredientSchema.partial();

// --- ATC ADMIN ROUTES ---
// Covers: AnatomicalClass, TherapeuticClass, PharmacologicalClass, ChemicalClass, ChemicalSubstance
const AnatomicalClassSchema = z.object({
  atcCode: z.string().length(1, "ATC code must be a single character"),
  name: z.string().min(1, "Name is required"),
});
const AnatomicalClassUpdateSchema = AnatomicalClassSchema.partial();

const TherapeuticClassSchema = z.object({
  atcCode: z.string().length(3, "ATC code must be 3 characters"),
  name: z.string().min(1, "Name is required"),
  parentId: z.number().int().positive(),
});
const TherapeuticClassUpdateSchema = TherapeuticClassSchema.partial();

const PharmacologicalClassSchema = z.object({
  atcCode: z.string().length(4, "ATC code must be 4 characters"),
  name: z.string().min(1, "Name is required"),
  parentId: z.number().int().positive(),
});
const PharmacologicalClassUpdateSchema = PharmacologicalClassSchema.partial();

const ChemicalClassSchema = z.object({
  atcCode: z.string().length(5, "ATC code must be 5 characters"),
  name: z.string().min(1, "Name is required"),
  parentId: z.number().int().positive(),
});
const ChemicalClassUpdateSchema = ChemicalClassSchema.partial();

const ChemicalSubstanceSchema = z.object({
  atcCode: z.string().length(7, "ATC code must be 7 characters"),
  name: z.string().min(1, "Name is required"),
  parentId: z.number().int().positive(),
});
const ChemicalSubstanceUpdateSchema = ChemicalSubstanceSchema.partial();


// MANUFACTURER
const manufacturerSchema = z.object({
  name: z.string().min(1, 'Manufacturer name required'),
  country: z.string().optional(),
  contactInfo: z.string().optional(),
});

// GENERIC MEDICATION
const genericMedicationSchema = z.object({
  name: z.string().min(1, 'Generic medication name required'),
  inn: z.string().optional(),
  atcCode: z.string().optional(),
  description: z.string().optional(),
  translations: z.any().optional(),
  categoryIds: z.array(z.number().int().positive()).optional(),
  chemicalClassIds: z.array(z.number().int().positive()).optional(),
  therapeuticClassIds: z.array(z.number().int().positive()).optional(),
});

// INDICATION
const indicationSchema = z.object({
  genericMedicationId: z.number().int().positive(),
  indication: z.string().min(1, 'Indication required'),
  translations: z.any().optional(),
});

module.exports = {
  // Core
  paginationSchema,

  // Pharmacy
  editPharmacySchema,
  registerSchema,
  editProfileSchema,

  // Users
  loginSchema,
  addUserSchema,
  editUserSchema,
  createInviteUserSchema,
  acceptInviteSchema,
  inviteUserSchema,
  createInviteUserSchema,
  pinResetSchema,
  adminRegisterSchema,
  adminLoginSchema,

  // Medications
  createMedicationSchema,
  updateMedicationSchema,
  medicationFilterSchema,

  // Filters
  prescriptionFilterSchema,
  orderFilterSchema,
  adminUserFilterSchema,
  pharmacyUserFilterSchema,

  // Manufacturers & Generics
  manufacturerSchema,
  genericMedicationSchema,
  indicationSchema,

  // Generic Names
  GenericNameSchema,
  GenericNameUpdateSchema,

  // Active Substances
  ActiveSubstanceSchema,
  ActiveSubstanceUpdateSchema,

  // Medication Ingredients
  MedicationIngredientSchema,
  MedicationIngredientUpdateSchema,

  // ATC Classification
  AnatomicalClassSchema,
  AnatomicalClassUpdateSchema,
  TherapeuticClassSchema,
  TherapeuticClassUpdateSchema,
  PharmacologicalClassSchema,
  PharmacologicalClassUpdateSchema,
  ChemicalClassSchema,
  ChemicalClassUpdateSchema,
  ChemicalSubstanceSchema,
  ChemicalSubstanceUpdateSchema,
  settingsPatchSchema,
};