export const FOOD_CATEGORIES = [
  'Biryani',
  'Breakfast and Tiffins',
  'South Indian',
  'North Indian',
  'Chinese',
  'Pizza',
  'Burgers',
  'Shawarma',
  'Rolls and Wraps',
  'Fried Chicken',
  'Seafood',
  'Andhra Meals',
  'Vegetarian',
  'Street Food',
  'Snacks',
  'Desserts',
  'Ice Cream',
  'Cakes and Bakery',
  'Juices and Milkshakes',
  'Beverages',
] as const;

export type FoodCategory = (typeof FOOD_CATEGORIES)[number];

export const CATEGORY_IMAGE_MAP: Record<string, string> = {
  Biryani: '/images/food/biryani.jpg',
  'Breakfast and Tiffins': '/images/food/breakfast_tiffins.jpg',
  'South Indian': '/images/food/south_indian.jpg',
  'North Indian': '/images/food/north_indian.jpg',
  Chinese: '/images/food/chinese.jpg',
  Pizza: '/images/food/pizza.jpg',
  Burgers: '/images/food/burgers.jpg',
  Shawarma: '/images/food/shawarma.jpg',
  'Rolls and Wraps': '/images/food/rolls_wraps.jpg',
  'Fried Chicken': '/images/food/fried_chicken.jpg',
  Seafood: '/images/food/seafood.jpg',
  'Andhra Meals': '/images/food/andhra_meals.jpg',
  Vegetarian: '/images/food/vegetarian.jpg',
  'Street Food': '/images/food/street_food.jpg',
  Snacks: '/images/food/snacks.jpg',
  Desserts: '/images/food/desserts.jpg',
  'Ice Cream': '/images/food/ice_cream.jpg',
  'Cakes and Bakery': '/images/food/cakes_bakery.jpg',
  'Juices and Milkshakes': '/images/food/juices_milkshakes.jpg',
  Beverages: '/images/food/beverages.jpg',
};

export function getCategoryImage(category: string): string {
  return CATEGORY_IMAGE_MAP[category] || '/images/food/andhra_meals.jpg';
}
